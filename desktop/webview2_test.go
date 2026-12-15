package main

import "testing"

func TestIsValidWebView2Version(t *testing.T) {
	valid := []string{"131.0.2903.112", " 128.0.2739.79 ", "1.0"}
	for _, v := range valid {
		if !isValidWebView2Version(v) {
			t.Fatalf("expected %q to be valid", v)
		}
	}
	invalid := []string{"", "   ", "0.0.0.0", " 0.0.0.0 "}
	for _, v := range invalid {
		if isValidWebView2Version(v) {
			t.Fatalf("expected %q to be invalid", v)
		}
	}
}
