package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// wsConn is a zero-dependency RFC 6455 WebSocket client supporting ws://, wss://,
// HTTP CONNECT proxies, fragmented frames, Ping/Pong, and concurrent safe writes.
type wsConn struct {
	conn    net.Conn
	br      *bufio.Reader
	writeMu sync.Mutex
	closed  bool
}

func dialWebSocket(ctx context.Context, rawURL string, headers http.Header) (*wsConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("无效的 WebSocket 地址: %w", err)
	}
	var isTLS bool
	switch strings.ToLower(u.Scheme) {
	case "http", "ws":
		isTLS = false
	case "https", "wss":
		isTLS = true
	default:
		return nil, fmt.Errorf("不支持的协议: %s", u.Scheme)
	}

	host := u.Host
	hostname := u.Hostname()
	if u.Port() == "" {
		if isTLS {
			host = net.JoinHostPort(hostname, "443")
		} else {
			host = net.JoinHostPort(hostname, "80")
		}
	}

	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}

	httpURL := *u
	if isTLS {
		httpURL.Scheme = "https"
	} else {
		httpURL.Scheme = "http"
	}
	var rawConn net.Conn
	proxyURL, _ := http.ProxyFromEnvironment(&http.Request{URL: &httpURL})
	if proxyURL != nil && proxyURL.Host != "" {
		proxyAddr := proxyURL.Host
		if proxyURL.Port() == "" {
			if strings.EqualFold(proxyURL.Scheme, "https") {
				proxyAddr = net.JoinHostPort(proxyURL.Hostname(), "443")
			} else {
				proxyAddr = net.JoinHostPort(proxyURL.Hostname(), "80")
			}
		}
		rawConn, err = dialer.DialContext(ctx, "tcp", proxyAddr)
		if err != nil {
			return nil, fmt.Errorf("连接代理失败: %w", err)
		}
		if strings.EqualFold(proxyURL.Scheme, "https") {
			tlsProxy := tls.Client(rawConn, &tls.Config{ServerName: proxyURL.Hostname()})
			if err := tlsProxy.HandshakeContext(ctx); err != nil {
				_ = rawConn.Close()
				return nil, fmt.Errorf("代理 TLS 握手失败: %w", err)
			}
			rawConn = tlsProxy
		}
		connectReq := fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n", host, host)
		if proxyURL.User != nil {
			creds := base64.StdEncoding.EncodeToString([]byte(proxyURL.User.String()))
			connectReq += "Proxy-Authorization: Basic " + creds + "\r\n"
		}
		connectReq += "\r\n"
		if _, err := io.WriteString(rawConn, connectReq); err != nil {
			_ = rawConn.Close()
			return nil, err
		}
		pbr := bufio.NewReader(rawConn)
		presp, err := http.ReadResponse(pbr, &http.Request{Method: http.MethodConnect})
		if err != nil {
			_ = rawConn.Close()
			return nil, fmt.Errorf("代理 CONNECT 失败: %w", err)
		}
		_ = presp.Body.Close()
		if presp.StatusCode != 200 {
			_ = rawConn.Close()
			return nil, fmt.Errorf("代理拒绝 CONNECT: %s", presp.Status)
		}
	} else {
		rawConn, err = dialer.DialContext(ctx, "tcp", host)
		if err != nil {
			return nil, err
		}
	}

	if isTLS {
		tlsConn := tls.Client(rawConn, &tls.Config{ServerName: hostname})
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			_ = rawConn.Close()
			return nil, err
		}
		rawConn = tlsConn
	}

	// Cancel-aware handshake deadline.
	if deadline, ok := ctx.Deadline(); ok {
		_ = rawConn.SetDeadline(deadline)
	} else {
		_ = rawConn.SetDeadline(time.Now().Add(15 * time.Second))
	}

	keyBytes := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, keyBytes); err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	wsKey := base64.StdEncoding.EncodeToString(keyBytes)

	reqPath := u.RequestURI()
	if reqPath == "" {
		reqPath = "/"
	}
	var sb strings.Builder
	sb.WriteString("GET " + reqPath + " HTTP/1.1\r\n")
	sb.WriteString("Host: " + u.Host + "\r\n")
	sb.WriteString("Upgrade: websocket\r\n")
	sb.WriteString("Connection: Upgrade\r\n")
	sb.WriteString("Sec-WebSocket-Key: " + wsKey + "\r\n")
	sb.WriteString("Sec-WebSocket-Version: 13\r\n")
	for k, vals := range headers {
		for _, v := range vals {
			sb.WriteString(k + ": " + v + "\r\n")
		}
	}
	sb.WriteString("\r\n")

	if _, err := io.WriteString(rawConn, sb.String()); err != nil {
		_ = rawConn.Close()
		return nil, err
	}

	br := bufio.NewReaderSize(rawConn, 64*1024)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = rawConn.Close()
		return nil, fmt.Errorf("WebSocket 握手失败: %w", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		_ = resp.Body.Close()
		_ = rawConn.Close()
		return nil, fmt.Errorf("WebSocket 握手被拒绝 (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	sum := sha1.Sum([]byte(wsKey + wsGUID))
	expectedAccept := base64.StdEncoding.EncodeToString(sum[:])
	if strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")) != expectedAccept {
		_ = rawConn.Close()
		return nil, errors.New("WebSocket Sec-WebSocket-Accept 校验失败")
	}

	_ = rawConn.SetDeadline(time.Time{})
	return &wsConn{conn: rawConn, br: br}, nil
}

func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed {
		return net.ErrClosed
	}

	var maskKey [4]byte
	if _, err := io.ReadFull(rand.Reader, maskKey[:]); err != nil {
		return err
	}

	header := make([]byte, 0, 14)
	header = append(header, 0x80|(opcode&0x0F))
	n := len(payload)
	switch {
	case n < 126:
		header = append(header, 0x80|byte(n))
	case n <= 65535:
		header = append(header, 0x80|126, byte(n>>8), byte(n))
	default:
		var lenBuf [8]byte
		binary.BigEndian.PutUint64(lenBuf[:], uint64(n))
		header = append(header, 0x80|127)
		header = append(header, lenBuf[:]...)
	}
	header = append(header, maskKey[:]...)

	masked := make([]byte, n)
	for i := 0; i < n; i++ {
		masked[i] = payload[i] ^ maskKey[i&3]
	}

	_ = c.conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	if _, err := c.conn.Write(header); err != nil {
		return err
	}
	if n > 0 {
		if _, err := c.conn.Write(masked); err != nil {
			return err
		}
	}
	return nil
}

func (c *wsConn) WriteJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.writeFrame(0x1, b)
}

func (c *wsConn) WritePong(payload []byte) error {
	return c.writeFrame(0xA, payload)
}

func (c *wsConn) Close() error {
	c.writeMu.Lock()
	already := c.closed
	c.closed = true
	c.writeMu.Unlock()
	if !already {
		_ = c.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		// Best-effort close frame.
		_, _ = c.conn.Write([]byte{0x88, 0x80, 0, 0, 0, 0})
	}
	return c.conn.Close()
}

func (c *wsConn) ReadMessage() ([]byte, error) {
	var assembled []byte
	var messageOp byte
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return nil, err
		}
		fin := (hdr[0] & 0x80) != 0
		op := hdr[0] & 0x0F
		masked := (hdr[1] & 0x80) != 0
		length := uint64(hdr[1] & 0x7F)
		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		if length > 8*1024*1024 {
			return nil, fmt.Errorf("WebSocket 帧过大: %d bytes", length)
		}
		var maskKey [4]byte
		if masked {
			if _, err := io.ReadFull(c.br, maskKey[:]); err != nil {
				return nil, err
			}
		}
		payload := make([]byte, length)
		if length > 0 {
			if _, err := io.ReadFull(c.br, payload); err != nil {
				return nil, err
			}
			if masked {
				for i := range payload {
					payload[i] ^= maskKey[i&3]
				}
			}
		}

		switch op {
		case 0x8: // Close
			return nil, io.EOF
		case 0x9: // Ping
			_ = c.WritePong(payload)
			continue
		case 0xA: // Pong
			continue
		case 0x1, 0x2: // Text / Binary
			messageOp = op
			assembled = append(assembled[:0], payload...)
			if fin {
				return assembled, nil
			}
		case 0x0: // Continuation
			if messageOp == 0 {
				return nil, errors.New("收到意外的 WebSocket continuation 帧")
			}
			assembled = append(assembled, payload...)
			if fin {
				return assembled, nil
			}
		}
	}
}
