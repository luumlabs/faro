package main

import (
	"io"
	"net"
	"os"
	"syscall"
	"testing"
	"time"
)

// newConn returns the native descriptor through a pointer to a C integer.
func openStream[FD ~int32](open func(*server, net.Conn, *FD) error, peer net.Conn) (FD, error) {
	var fd FD
	err := open(&server{}, peer, &fd)
	return fd, err
}

func TestFaroStreamHalfClose(t *testing.T) {
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	sent := []byte("faro echo")
	for i := 0; i < 128; i++ {
		remote, err := net.DialTCP("tcp4", nil, listener.Addr().(*net.TCPAddr))
		if err != nil {
			t.Fatal(err)
		}
		peer, err := listener.AcceptTCP()
		if err != nil {
			remote.Close()
			t.Fatal(err)
		}
		fd, err := openStream(newConn, remote)
		if err != nil {
			peer.Close()
			remote.Close()
			t.Fatal(err)
		}
		func() {
			defer peer.Close()
			client := os.NewFile(uintptr(fd), "faro-test-client")
			defer client.Close()
			if err := syscall.SetsockoptTimeval(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Sec: 4}); err != nil {
				t.Fatal(err)
			}
			conns.mu.Lock()
			transport := conns.m[fd].r
			conns.mu.Unlock()
			deadline := time.Now().Add(3 * time.Second)
			if err := transport.SetDeadline(deadline); err != nil {
				t.Fatalf("transport must support runtime polling: %v", err)
			}
			if err := peer.SetDeadline(deadline); err != nil {
				t.Fatal(err)
			}
			if _, err := client.Write(sent); err != nil {
				t.Fatal(err)
			}
			if err := syscall.Shutdown(int(fd), syscall.SHUT_WR); err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(peer)
			if err != nil || string(data) != string(sent) {
				t.Fatalf("stream %d: request/EOF incomplete: %q, %v", i, data, err)
			}
			if _, err := peer.Write(data); err != nil {
				t.Fatal(err)
			}
			if err := peer.CloseWrite(); err != nil {
				t.Fatal(err)
			}
			data, err = io.ReadAll(client)
			if err != nil || string(data) != string(sent) {
				t.Fatalf("stream %d: response/EOF incomplete: %q, %v", i, data, err)
			}
		}()
	}
}
