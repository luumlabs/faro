// Package androidclient runs Faro Mobile's tailnet node inside the Android app.
package androidclient

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"sync"
	"time"
)

type dialer func(context.Context, string, string) (net.Conn, error)

type forward struct {
	listener    net.Listener
	http        *http.Server
	transport   *http.Transport
	secret      string
	mu          sync.Mutex
	connections map[net.Conn]bool
	closed      bool
}

func openForward(address string, dial dialer) (*forward, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	secret := make([]byte, 32)
	if _, err = rand.Read(secret); err != nil {
		listener.Close()
		return nil, err
	}
	transport := &http.Transport{
		DialContext:         func(ctx context.Context, network, _ string) (net.Conn, error) { return dial(ctx, network, address) },
		MaxIdleConnsPerHost: 8, IdleConnTimeout: 70 * time.Second,
	}
	target := &url.URL{Scheme: "http", Host: address}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			query := p.Out.URL.Query()
			query.Del("_ft")
			p.Out.URL.RawQuery = query.Encode()
		}, Transport: transport, FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Base unavailable", http.StatusBadGateway)
		},
	}
	f := &forward{listener: listener, transport: transport, secret: hex.EncodeToString(secret), connections: make(map[net.Conn]bool)}
	f.http = &http.Server{
		ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 32 << 10,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			values := r.URL.Query()["_ft"]
			if len(values) != 1 || subtle.ConstantTimeCompare([]byte(values[0]), []byte(f.secret)) != 1 {
				http.Error(w, "Forbidden", http.StatusForbidden)
				return
			}
			proxy.ServeHTTP(w, r)
		}),
		ConnState: func(c net.Conn, state http.ConnState) {
			if state != http.StateNew {
				return
			}
			f.mu.Lock()
			closed := f.closed
			if !closed {
				f.connections[c] = true
			}
			f.mu.Unlock()
			if closed {
				_ = c.Close()
			}
		},
	}
	go func() {
		_ = f.http.Serve(&trackedListener{Listener: listener, remove: func(c net.Conn) { f.mu.Lock(); delete(f.connections, c); f.mu.Unlock() }})
	}()
	return f, nil
}

// net/http relinquishes upgraded WebSockets. They must also close when the app rotates its listener.
type trackedListener struct {
	net.Listener
	remove func(net.Conn)
}
type trackedConn struct {
	net.Conn
	remove func(net.Conn)
	once   sync.Once
}

func (l *trackedListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &trackedConn{Conn: c, remove: l.remove}, nil
}
func (c *trackedConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() { c.remove(c) })
	return err
}
func (f *forward) close() {
	f.mu.Lock()
	f.closed = true
	conns := make([]net.Conn, 0, len(f.connections))
	for c := range f.connections {
		conns = append(conns, c)
	}
	f.mu.Unlock()
	_ = f.listener.Close()
	for _, c := range conns {
		_ = c.Close()
	}
	_ = f.http.Close()
	f.transport.CloseIdleConnections()
}
func (f *forward) result() map[string]any {
	port := f.listener.Addr().(*net.TCPAddr).Port
	return map[string]any{"localPort": port, "url": "http://" + f.listener.Addr().String(), "secret": f.secret}
}

var errPeer = errors.New("the paired base is not available in this private network")
