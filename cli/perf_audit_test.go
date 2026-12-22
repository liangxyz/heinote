package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func collectAuditAllowLines(file *ast.File, fset *token.FileSet) map[int]bool {
	allowed := map[int]bool{}
	for _, cg := range file.Comments {
		for _, c := range cg.List {
			if _, rest, ok := strings.Cut(c.Text, "perf:allow"); ok && strings.TrimSpace(strings.TrimSuffix(rest, "*/")) != "" {
				start := fset.PositionFor(c.Pos(), false).Line
				end := fset.PositionFor(c.End(), false).Line
				for ln := start; ln <= end; ln++ {
					allowed[ln] = true
				}
			}
		}
	}
	return allowed
}

func auditGoPerfAndCompat(t *testing.T, rel string, src any) []string {
	t.Helper()
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, rel, src, parser.ParseComments)
	if err != nil {
		t.Fatalf("parse %s: %v", rel, err)
	}
	allowed := collectAuditAllowLines(file, fset)
	isAllowed := func(ln int) bool { return allowed[ln] || allowed[ln-1] }
	lineOf := func(p token.Pos) int { return fset.PositionFor(p, false).Line }

	var issues []string

	// 1. Cross-platform files must not read os.Getenv("HOME") / os.LookupEnv("HOME") directly.
	isUnixOnly := strings.HasSuffix(rel, "_unix.go") || strings.HasSuffix(rel, "_darwin.go") || strings.HasSuffix(rel, "_linux.go")
	if !isUnixOnly {
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok || len(call.Args) != 1 {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || (sel.Sel.Name != "Getenv" && sel.Sel.Name != "LookupEnv") {
				return true
			}
			id, ok := sel.X.(*ast.Ident)
			if !ok || id.Name != "os" {
				return true
			}
			lit, ok := call.Args[0].(*ast.BasicLit)
			if ok && lit.Kind == token.STRING && strings.Trim(lit.Value, "\"`") == "HOME" {
				ln := lineOf(call.Pos())
				if !isAllowed(ln) {
					issues = append(issues, rel+": raw os."+sel.Sel.Name+`("HOME") breaks Windows (use os.UserHomeDir)`)
				}
			}
			return true
		})
	}

	// 2. Every time.NewTicker in a function must have a matching Stop() or escape via return/field.
	ast.Inspect(file, func(n ast.Node) bool {
		var body *ast.BlockStmt
		switch fn := n.(type) {
		case *ast.FuncDecl:
			body = fn.Body
		case *ast.FuncLit:
			body = fn.Body
		default:
			return true
		}
		if body == nil {
			return false
		}
		stopped := map[string]bool{}
		escaped := map[string]bool{}
		type decl struct {
			name string
			line int
		}
		var decls []decl
		ast.Inspect(body, func(cn ast.Node) bool {
			switch node := cn.(type) {
			case *ast.AssignStmt:
				for i, rhs := range node.Rhs {
					call, ok := rhs.(*ast.CallExpr)
					if !ok {
						continue
					}
					sel, ok := call.Fun.(*ast.SelectorExpr)
					if !ok || sel.Sel.Name != "NewTicker" {
						continue
					}
					if x, ok := sel.X.(*ast.Ident); ok && x.Name == "time" {
						if i < len(node.Lhs) {
							if id, ok := node.Lhs[i].(*ast.Ident); ok {
								decls = append(decls, decl{name: id.Name, line: lineOf(call.Pos())})
							}
						}
					}
				}
			case *ast.CallExpr:
				if sel, ok := node.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Stop" {
					if id, ok := sel.X.(*ast.Ident); ok {
						stopped[id.Name] = true
					}
				}
			case *ast.ReturnStmt:
				for _, r := range node.Results {
					if id, ok := r.(*ast.Ident); ok {
						escaped[id.Name] = true
					}
				}
			}
			return true
		})
		for _, d := range decls {
			if !stopped[d.name] && !escaped[d.name] && !isAllowed(d.line) {
				issues = append(issues, rel+": time.NewTicker without Stop()")
			}
		}

		// 3. No regexp.Compile / MustCompile inside loops.
		var walkLoop func(ast.Node, int)
		walkLoop = func(cur ast.Node, depth int) {
			if cur == nil {
				return
			}
			switch v := cur.(type) {
			case *ast.FuncLit:
				if v != n {
					return
				}
			case *ast.ForStmt:
				walkLoop(v.Body, depth+1)
				return
			case *ast.RangeStmt:
				walkLoop(v.Body, depth+1)
				return
			case *ast.CallExpr:
				if depth > 0 {
					if sel, ok := v.Fun.(*ast.SelectorExpr); ok {
						if x, ok := sel.X.(*ast.Ident); ok && x.Name == "regexp" &&
							(sel.Sel.Name == "Compile" || sel.Sel.Name == "MustCompile") {
							ln := lineOf(v.Pos())
							if !isAllowed(ln) {
								issues = append(issues, rel+": regexp."+sel.Sel.Name+" inside loop")
							}
						}
					}
				}
			}
			ast.Inspect(cur, func(ch ast.Node) bool {
				if ch == cur {
					return true
				}
				walkLoop(ch, depth)
				return false
			})
		}
		walkLoop(body, 0)
		return true
	})

	return issues
}

func TestCLIGoPerfAndCrossPlatformAudit(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	var allIssues []string
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		allIssues = append(allIssues, auditGoPerfAndCompat(t, filepath.ToSlash(name), nil)...)
	}
	if len(allIssues) > 0 {
		t.Fatalf("CLI Go perf/compat audit violations:\n%s", strings.Join(allIssues, "\n"))
	}
}

func TestCLIGoPerfAuditDetector(t *testing.T) {
	bad := `package sample
import ("os"; "regexp"; "time")
func f(xs []string) {
	_ = os.Getenv("HOME")
	tk := time.NewTicker(time.Second)
	_ = tk
	for _, x := range xs {
		_ = regexp.MustCompile(x)
	}
}
`
	issues := auditGoPerfAndCompat(t, "sample.go", bad)
	if len(issues) != 3 {
		t.Fatalf("expected 3 audit issues, got %d: %v", len(issues), issues)
	}
}
