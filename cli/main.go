package main

import (
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
)

type commandSpec struct {
	name         string
	group        string
	usage        string
	help         string
	flags        []flagSpec
	requireToken bool
	run          func(c *Client, args []string)
}

var (
	commands   = map[string]commandSpec{}
	groupOrder = []string{
		"页面与搜索",
		"数据库",
		"页面聊天室",
		"事件通知与 Webhook",
		"闪念",
		"待办",
		"附件与批量导入",
		"跨实例挂载",
		"运维只读",
		"认证、诊断与更新",
	}
)

func register(name string, spec commandSpec) {
	spec.name = name
	if spec.usage == "" {
		spec.usage = "heinote " + name
	}
	commands[name] = spec
}

func init() {
	registerPageReadCommands()
	registerPageWriteCommands()
	registerPageManageCommands()
	registerSlidesCommands()
	registerAppCoreCommands()
	registerAppRuntimeCommands()
	registerDatabaseCommands()
	registerChatCommands()
	registerEventCommands()
	registerMemoCommands()
	registerTodoCommands()
	registerFileAndImportCommands()
	registerAdminCommands()
	registerMountCommands()
	registerIdentityCommands()
	registerDiagnosticCommands()
}

func printGroupedUsage() {
	fmt.Fprintf(os.Stderr, "heinote %s — 小黑笔记 HTTP API 命令行工具（零依赖静态二进制，默认自动静默更新）\n\n用法:\n  heinote [全局选项] <command> [args...]\n  heinote help [command] [--json]\n", Version)

	byGroup := map[string][]commandSpec{}
	for _, spec := range commands {
		byGroup[spec.group] = append(byGroup[spec.group], spec)
	}
	for _, g := range groupOrder {
		list := byGroup[g]
		if len(list) == 0 {
			continue
		}
		sort.Slice(list, func(i, j int) bool { return list[i].name < list[j].name })
		fmt.Fprintf(os.Stderr, "\n%s:\n", g)
		for _, spec := range list {
			fmt.Fprintf(os.Stderr, "  %-20s %s\n", spec.name, spec.help)
		}
	}
	fmt.Fprintln(os.Stderr, "\n全局选项:\n  --compact            输出单行紧凑 JSON（省 token，也可用 HEINOTE_COMPACT=1）\n  --quiet, -q          静默 stderr 的 HTTP 状态日志行\n  --instance <NAME>    选择已保存实例别名（也可用 HEINOTE_INSTANCE）\n  --agent <KEY>        选择本机 Agent 身份档案（也可用 HEINOTE_AGENT）\n  --url <URL>          临时覆盖 HEINOTE_URL（自动按域名匹配已保存实例）\n  --token <TOKEN>      临时覆盖 HEINOTE_TOKEN\n  --timeout <秒>       自定义 HTTP 超时秒数（默认 60）")
	fmt.Fprintln(os.Stderr, "\n环境变量:\n  HEINOTE_INSTANCE     指定实例别名\n  HEINOTE_AGENT        指定本机 Agent 档案键名（多 Agent 共用一台机器时隔离凭证与游标）\n  HEINOTE_URL          小黑笔记服务地址（未设置时按 config.json / 本机桌面端 / 默认值回退）\n  HEINOTE_TOKEN        Agent Bearer 令牌\n  HEINOTE_CONFIG_DIR   覆盖配置目录（默认 ~/.config/heinote）\n  HEINOTE_AUTO_UPDATE  默认开启（设为 0/false 可禁用后台自动静默更新）\n  HEINOTE_COMPACT      设为 1/true 默认输出单行紧凑 JSON")
}

func cmdHelp(args []string) {
	asJSON := false
	target := ""
	for _, a := range args {
		if a == "--json" {
			asJSON = true
		} else if a == "--compact" {
			globalCompact = true
		} else if !strings.HasPrefix(a, "-") && target == "" {
			target = a
		}
	}

	if target != "" {
		spec, ok := commands[target]
		if !ok {
			unknownSubcommand(target)
		}
		if asJSON {
			flags := make([]flagMetaJSON, 0, len(spec.flags))
			for _, f := range spec.flags {
				flags = append(flags, f.toMeta())
			}
			emit(200, map[string]any{
				"name":         spec.name,
				"group":        spec.group,
				"usage":        spec.usage,
				"help":         spec.help,
				"requireToken": spec.requireToken,
				"flags":        flags,
			})
			return
		}
		renderCommandHelp(os.Stderr, spec)
		return
	}

	if asJSON {
		names := make([]string, 0, len(commands))
		for name := range commands {
			names = append(names, name)
		}
		sort.Strings(names)
		items := make([]map[string]any, 0, len(names))
		for _, name := range names {
			spec := commands[name]
			flags := make([]flagMetaJSON, 0, len(spec.flags))
			for _, f := range spec.flags {
				flags = append(flags, f.toMeta())
			}
			items = append(items, map[string]any{
				"name":         spec.name,
				"group":        spec.group,
				"usage":        spec.usage,
				"help":         spec.help,
				"requireToken": spec.requireToken,
				"flags":        flags,
			})
		}
		emit(200, map[string]any{
			"version":  Version,
			"groups":   groupOrder,
			"commands": items,
		})
		return
	}

	printGroupedUsage()
}

func unknownSubcommand(sub string) {
	allNames := make([]string, 0, len(commands))
	for name := range commands {
		allNames = append(allNames, name)
	}
	suggestions := suggestClosest(sub, allNames, 3)
	msg := fmt.Sprintf("未知子命令: %s", sub)
	if len(suggestions) > 0 {
		msg += fmt.Sprintf("（你是想用 %s 吗？）", strings.Join(suggestions, " / "))
	}
	msg += "。运行 `heinote --help` 或 `heinote help --json` 查看全部命令。"
	die(msg, 2)
}

// consumeLeadingGlobalFlags strips global options placed before the subcommand.
func consumeLeadingGlobalFlags(args []string) []string {
	i := 0
	for i < len(args) {
		a := args[i]
		switch {
		case a == "--compact":
			globalCompact = true
			i++
		case a == "--quiet" || a == "-q":
			globalQuiet = true
			i++
		case a == "--instance":
			if i+1 >= len(args) {
				die("全局选项 --instance 缺少参数值", 2)
			}
			globalInstance = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--instance="):
			globalInstance = a[len("--instance="):]
			i++
		case a == "--agent":
			if i+1 >= len(args) {
				die("全局选项 --agent 缺少参数值", 2)
			}
			globalAgent = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--agent="):
			globalAgent = a[len("--agent="):]
			i++
		case a == "--url":
			if i+1 >= len(args) {
				die("全局选项 --url 缺少参数值", 2)
			}
			globalURL = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--url="):
			globalURL = a[len("--url="):]
			i++
		case a == "--token":
			if i+1 >= len(args) {
				die("全局选项 --token 缺少参数值", 2)
			}
			globalToken = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--token="):
			globalToken = a[len("--token="):]
			i++
		case a == "--timeout":
			if i+1 >= len(args) {
				die("全局选项 --timeout 缺少参数值", 2)
			}
			sec, err := strconv.Atoi(args[i+1])
			if err != nil || sec <= 0 {
				die("全局选项 --timeout 需要正整数秒数", 2)
			}
			globalTimeoutSec = sec
			i += 2
		case strings.HasPrefix(a, "--timeout="):
			sec, err := strconv.Atoi(a[len("--timeout="):])
			if err != nil || sec <= 0 {
				die("全局选项 --timeout 需要正整数秒数", 2)
			}
			globalTimeoutSec = sec
			i++
		default:
			return args[i:]
		}
	}
	return nil
}

func main() {
	cleanupOldBinaryOnStartup()
	args := consumeLeadingGlobalFlags(os.Args[1:])
	if len(args) == 0 {
		printGroupedUsage()
		os.Exit(2)
	}
	sub := args[0]
	rest := args[1:]

	if sub == "-h" || sub == "--help" {
		printGroupedUsage()
		return
	}
	if sub == "help" {
		cmdHelp(rest)
		return
	}
	if sub == "-v" || sub == "--version" {
		cmdVersion(newClient(false), []string{"--local"})
		return
	}
	// Hidden internal command spawned asynchronously for silent auto-updates.
	if sub == "__bg-update" {
		cmdBgUpdate(rest)
		return
	}

	spec, ok := commands[sub]
	if !ok {
		unknownSubcommand(sub)
	}
	for _, arg := range rest {
		if arg == "--" {
			break
		}
		if arg == "-h" || arg == "--help" {
			renderCommandHelp(os.Stderr, spec)
			return
		}
	}

	currentCmdUsage = spec.usage
	client := newClient(spec.requireToken)
	spec.run(client, rest)
}
