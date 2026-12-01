//go:build ignore

// Build the pinned WireGuard implementation with its public initial handshake hash
// evaluated at build time. The protocol label includes a contributor contact.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/crypto/blake2s"
)

func prepare(goBinary, output string) error {
	info, err := exec.Command(goBinary, "mod", "download", "-json", "github.com/tailscale/wireguard-go").Output()
	if err != nil {
		return fmt.Errorf("locate pinned WireGuard module: %w", err)
	}
	var mod struct{ Dir, Version string }
	if err := json.Unmarshal(info, &mod); err != nil || !filepath.IsAbs(mod.Dir) {
		return fmt.Errorf("missing WireGuard module directory")
	}
	original := filepath.Join(mod.Dir, "device", "noise-protocol.go")
	src, err := os.ReadFile(original)
	if err != nil {
		return err
	}
	if fmt.Sprintf("%x", sha256.Sum256(src)) != "58eb96189d26b47042ea64dbc4ffbbb637fd4561170341ca02b152f724e530ea" {
		return fmt.Errorf("WireGuard initialization changed; verify the protocol vectors before updating the build")
	}
	literal := func(name string) (string, []byte, error) {
		matches := regexp.MustCompile(`(?m)^\s*` + name + `\s*=\s*("[^"\n]+")\n`).FindSubmatch(src)
		if matches == nil {
			return "", nil, fmt.Errorf("missing WireGuard constant %s", name)
		}
		value, err := strconv.Unquote(string(matches[1]))
		return value, matches[0], err
	}
	construction, _, err := literal("NoiseConstruction")
	if err != nil {
		return err
	}
	label, declaration, err := literal("WGIdentifier")
	if err != nil {
		return err
	}
	chain := blake2s.Sum256([]byte(construction))
	hash := blake2s.Sum256(append(chain[:], []byte(label)...))
	octets := make([]string, len(hash))
	for i, v := range hash {
		octets[i] = fmt.Sprintf("0x%02x", v)
	}
	call := []byte("mixHash(&InitialHash, &InitialChainKey, []byte(WGIdentifier))")
	if bytes.Count(src, call) != 1 {
		return fmt.Errorf("unexpected WireGuard initialization")
	}
	src = bytes.Replace(src, declaration, []byte("\n"), 1)
	src = bytes.Replace(src, call, []byte("InitialHash = [blake2s.Size]byte{"+strings.Join(octets, ",")+"}"), 1)
	dir, err := filepath.Abs(output)
	if err != nil {
		return err
	}
	// Workspaces support local module replacements without changing the verified module cache.
	// Use a relative replacement so that go version -m has the same path on every builder.
	fork := filepath.Join(dir, "wireguard")
	if err := os.CopyFS(fork, os.DirFS(mod.Dir)); err != nil {
		return err
	}
	replacement := filepath.Join(fork, "device", "noise-protocol.go")
	if err := os.WriteFile(replacement, src, 0600); err != nil {
		return err
	}
	if _, err := fs.Stat(os.DirFS(fork), "LICENSE"); err != nil {
		return err
	}
	project, err := os.Getwd()
	if err != nil {
		return err
	}
	init := exec.Command(goBinary, "work", "init", project)
	init.Dir = dir
	init.Env = append(os.Environ(), "GOWORK=off")
	if output, err := init.CombinedOutput(); err != nil {
		return fmt.Errorf("create build workspace: %s: %w", output, err)
	}
	edit := exec.Command(goBinary, "work", "edit", "-replace=github.com/tailscale/wireguard-go@"+mod.Version+"=./wireguard")
	edit.Dir = dir
	edit.Env = append(os.Environ(), "GOWORK="+filepath.Join(dir, "go.work"))
	if output, err := edit.CombinedOutput(); err != nil {
		return fmt.Errorf("pin build replacement: %s: %w", output, err)
	}
	return nil
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: wireguard-init GO OUTPUT-DIRECTORY")
		os.Exit(2)
	}
	if err := prepare(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
