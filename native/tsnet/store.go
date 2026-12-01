package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"

	"tailscale.com/ipn"
	"tailscale.com/ipn/store"
	"tailscale.com/types/logger"
)

// sessionStore is the node's state file (tailscaled.state in the state dir,
// the file tsnet uses by default) with what tailscale leaves out: a write
// that fails is logged here (tailscale only mentions it in its backend log,
// which the app does not keep), and saved tells whether the next start will
// find the sign-in.
type sessionStore struct {
	*store.FileStore
	path string
	logf func(string, ...any)

	mu       sync.Mutex
	writeErr error // why the last failed write failed
}

func openSessionStore(path string, logf func(string, ...any)) (*sessionStore, error) {
	st, err := store.New(logger.Discard, path)
	if err != nil {
		return nil, err
	}
	fs, ok := st.(*store.FileStore)
	if !ok {
		return nil, fmt.Errorf("unexpected state store %T", st)
	}
	return &sessionStore{FileStore: fs, path: path, logf: logf}, nil
}

// WriteState implements ipn.StateStore.
func (s *sessionStore) WriteState(id ipn.StateKey, bs []byte) error {
	err := s.FileStore.WriteState(id, bs)
	if err != nil {
		s.logf("state: writing %q: %v", id, err)
		s.mu.Lock()
		s.writeErr = err
		s.mu.Unlock()
	}
	return err
}

// saved reports whether the file on disk holds the profile the node is
// signed in with, and everything else tailscale asked to keep. It compares
// with the file itself: the store keeps a value in memory even when writing
// it failed, and a profile tailscale never wrote is in neither.
func (s *sessionStore) saved() error {
	var onDisk map[ipn.StateKey][]byte // the format of store.FileStore
	read := false
	for k, v := range s.FileStore.All() { // holds the store's lock: no write lands between the file and the comparison
		if !read {
			read = true
			bs, err := os.ReadFile(s.path)
			if err == nil {
				err = json.Unmarshal(bs, &onDisk)
			}
			if err != nil {
				return err
			}
		}
		if !bytes.Equal(onDisk[k], v) {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.writeErr != nil {
				return s.writeErr
			}
			return fmt.Errorf("%q is not in the state file", k)
		}
	}
	if len(onDisk[ipn.StateKey(onDisk[ipn.CurrentProfileStateKey])]) == 0 {
		return errors.New("tailscale did not write the profile")
	}
	return nil
}
