package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
)

type rpcResponse struct {
	Result json.RawMessage
	Err    string
}

type jsonrpcHandlers struct {
	OnServerRequest func(id json.RawMessage, method string, params json.RawMessage)
	OnNotification  func(method string, params json.RawMessage) (stop bool)
	OnExit          func(waitErr error)
}

// jsonrpcConn manages a newline-delimited JSON-RPC 2.0 stdio subprocess.
// Uses bufio.Reader (no 64KB bufio.Scanner truncation limit) and process-tree
// cleanup on Close / context cancel.
type jsonrpcConn struct {
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	writeMu  sync.Mutex
	nextID   atomic.Int64
	pending  map[int64]chan rpcResponse
	pendMu   sync.Mutex
	closed   atomic.Bool
	readerWg sync.WaitGroup

	stderrMu  sync.Mutex
	stderrBuf bytes.Buffer
}

func startJSONRPCConn(
	ctx context.Context,
	bin string,
	args []string,
	cwd string,
	env []string,
	handlers jsonrpcHandlers,
) (*jsonrpcConn, error) {
	cmd := exec.Command(bin, args...)
	configureAgentCmd(cmd)
	if cwd != "" {
		cmd.Dir = cwd
	}
	if len(env) > 0 {
		cmd.Env = env
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}

	c := &jsonrpcConn{
		cmd:     cmd,
		stdin:   stdin,
		pending: map[int64]chan rpcResponse{},
	}

	// Drain stderr into bounded ring (keep last 8KB for error diagnostics).
	c.readerWg.Add(1)
	go func() {
		defer c.readerWg.Done()
		buf := make([]byte, 4096)
		for {
			n, rerr := stderr.Read(buf)
			if n > 0 {
				c.stderrMu.Lock()
				c.stderrBuf.Write(buf[:n])
				if c.stderrBuf.Len() > 8192 {
					keep := append([]byte{}, c.stderrBuf.Bytes()[c.stderrBuf.Len()-8192:]...)
					c.stderrBuf.Reset()
					c.stderrBuf.Write(keep)
				}
				c.stderrMu.Unlock()
			}
			if rerr != nil {
				return
			}
		}
	}()

	// Context cancellation watchdog.
	stopWatch := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			c.Close()
		case <-stopWatch:
		}
	}()

	// Stdout JSON-RPC reader using bufio.Reader (arbitrary line length).
	c.readerWg.Add(1)
	go func() {
		defer c.readerWg.Done()
		defer close(stopWatch)

		br := bufio.NewReaderSize(stdout, 64*1024)
		for {
			line, rerr := readLineUnlimited(br)
			if len(line) > 0 {
				trimmed := bytes.TrimSpace(line)
				if len(trimmed) > 0 && trimmed[0] == '{' {
					if stop := c.dispatchLine(trimmed, handlers); stop {
						c.Close()
						break
					}
				}
			}
			if rerr != nil {
				break
			}
		}

		waitErr := cmd.Wait()
		c.failAllPending(waitErr)
		if handlers.OnExit != nil {
			handlers.OnExit(waitErr)
		}
	}()

	return c, nil
}

func readLineUnlimited(br *bufio.Reader) ([]byte, error) {
	var out []byte
	for {
		frag, isPrefix, err := br.ReadLine()
		if len(frag) > 0 {
			out = append(out, frag...)
		}
		if !isPrefix || err != nil {
			return out, err
		}
	}
}

func (c *jsonrpcConn) dispatchLine(line []byte, h jsonrpcHandlers) bool {
	var msg struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(line, &msg); err != nil {
		return false
	}

	hasID := len(bytes.TrimSpace(msg.ID)) > 0 && string(bytes.TrimSpace(msg.ID)) != "null"
	if msg.Method != "" {
		if hasID {
			if h.OnServerRequest != nil {
				go h.OnServerRequest(msg.ID, msg.Method, msg.Params)
			}
			return false
		}
		if h.OnNotification != nil {
			return h.OnNotification(msg.Method, msg.Params)
		}
		return false
	}

	// Response to our client request.
	if hasID {
		var reqID int64
		if err := json.Unmarshal(msg.ID, &reqID); err == nil {
			c.pendMu.Lock()
			ch := c.pending[reqID]
			delete(c.pending, reqID)
			c.pendMu.Unlock()
			if ch != nil {
				resp := rpcResponse{Result: msg.Result}
				if msg.Error != nil {
					resp.Err = fmt.Sprintf("RPC error %d: %s", msg.Error.Code, msg.Error.Message)
				}
				ch <- resp
			}
		}
	}
	return false
}

func (c *jsonrpcConn) failAllPending(waitErr error) {
	msg := "子进程已退出"
	if waitErr != nil {
		msg = waitErr.Error()
	}
	if tail := c.StderrTail(); tail != "" {
		msg = msg + ": " + tail
	}
	c.pendMu.Lock()
	defer c.pendMu.Unlock()
	for id, ch := range c.pending {
		delete(c.pending, id)
		ch <- rpcResponse{Err: msg}
	}
}

func (c *jsonrpcConn) writeJSONLine(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed.Load() {
		return errors.New("jsonrpc connection closed")
	}
	_, err = c.stdin.Write(b)
	return err
}

func (c *jsonrpcConn) StartCall(method string, params any) (<-chan rpcResponse, func(), error) {
	id := c.nextID.Add(1)
	ch := make(chan rpcResponse, 1)
	c.pendMu.Lock()
	c.pending[id] = ch
	c.pendMu.Unlock()

	cleanup := func() {
		c.pendMu.Lock()
		delete(c.pending, id)
		c.pendMu.Unlock()
	}

	payload := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
	}
	if params != nil {
		payload["params"] = params
	}
	if err := c.writeJSONLine(payload); err != nil {
		cleanup()
		return nil, func() {}, err
	}
	return ch, cleanup, nil
}

func (c *jsonrpcConn) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	ch, cleanup, err := c.StartCall(method, params)
	if err != nil {
		return nil, err
	}
	select {
	case res := <-ch:
		if res.Err != "" {
			return nil, errors.New(res.Err)
		}
		return res.Result, nil
	case <-ctx.Done():
		cleanup()
		return nil, ctx.Err()
	}
}

func (c *jsonrpcConn) Notify(method string, params any) error {
	payload := map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
	}
	if params != nil {
		payload["params"] = params
	}
	return c.writeJSONLine(payload)
}

func (c *jsonrpcConn) ReplyResult(id json.RawMessage, result any) error {
	return c.writeJSONLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  result,
	})
}

func (c *jsonrpcConn) ReplyError(id json.RawMessage, code int, message string) error {
	return c.writeJSONLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}

func (c *jsonrpcConn) StderrTail() string {
	c.stderrMu.Lock()
	defer c.stderrMu.Unlock()
	return strings.TrimSpace(c.stderrBuf.String())
}

func (c *jsonrpcConn) Close() {
	if c.closed.Swap(true) {
		return
	}
	c.writeMu.Lock()
	_ = c.stdin.Close()
	c.writeMu.Unlock()
	killAgentProcessTree(c.cmd)
}

func (c *jsonrpcConn) WaitReader() {
	c.readerWg.Wait()
}
