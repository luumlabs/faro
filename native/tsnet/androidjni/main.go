//go:build android && cgo

// The Android app loads this JNI library in its own process. Only the private node and its loopback forwarders live here.
package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unsafe"

	"faro/tsnet/androidclient"
)

var node androidclient.Node
var privateURL = regexp.MustCompile(`https?://[^\s]+|tskey-[A-Za-z0-9_-]+`)

type request struct {
	Interfaces   []phoneInterface `json:"interfaces"`
	DefaultRoute string           `json:"defaultRoute"`
	Debug        bool             `json:"debug"`
	Op           string           `json:"op"`
	Directory    string           `json:"directory"`
	Hostname     string           `json:"hostname"`
	Control      string           `json:"control"`
	Host         string           `json:"host"`
	Port         int              `json:"port"`
	Reset        bool             `json:"reset"`
}

func dispatch(r request) (any, error) {
	if r.Interfaces != nil {
		updateInterfaces(r.Interfaces, r.DefaultRoute)
	}
	switch r.Op {
	case "start":
		if err := node.Start(r.Directory, r.Hostname, r.Control); err != nil {
			return nil, err
		}
		return struct{}{}, nil
	case "interfaces":
		return struct{}{}, nil
	case "status":
		return node.Status()
	case "connect":
		return node.Connect(r.Host, r.Port, r.Reset)
	case "wake":
		node.Wake()
		return struct{}{}, nil
	case "stop", "logout":
		return struct{}{}, node.Stop(r.Directory, r.Op == "logout")
	default:
		return nil, errors.New("unknown node operation")
	}
}

//export faroNodeRequest
func faroNodeRequest(data *C.char, size C.int) *C.char {
	if size < 1 || size > 8192 {
		return C.CString(`{"error":"INVALID_ARGUMENT"}`)
	}
	var r request
	if json.Unmarshal(C.GoBytes(unsafe.Pointer(data), size), &r) != nil {
		return C.CString(`{"error":"INVALID_ARGUMENT"}`)
	}
	result, err := dispatch(r)
	if err != nil {
		if r.Debug && r.Op == "start" {
			detail := privateURL.ReplaceAllString(err.Error(), "[redacted]")
			if len(detail) > 350 {
				detail = detail[:350]
			}
			body, _ := json.Marshal(map[string]string{"error": "TUNNEL_UNAVAILABLE", "debugDetail": strings.ToValidUTF8(detail, "")})
			return C.CString(string(body))
		}
		return C.CString(`{"error":"TUNNEL_UNAVAILABLE"}`)
	}
	reply, err := json.Marshal(map[string]any{"result": result})
	if err != nil {
		return C.CString(`{"error":"TUNNEL_UNAVAILABLE"}`)
	}
	return C.CString(string(reply))
}
func main() {}
