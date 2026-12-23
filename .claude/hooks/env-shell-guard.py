r"""Write-target extractor for env-shell-guard.sh (the rules are listed in
that file's header). Run only by that hook, as
`python3 -I -S -X utf8 env-shell-guard.py` with the raw PreToolUse payload on
stdin, and only for payloads that mention ".env" or a vercel pull. stdout:
NUL-separated records. First record:
  OK     targets follow ("T<path>" write target, "P<src>\x01<dest>" copy pair)
  ASK    structural ask (unparseable, or unresolved target, with .env named)
  NOCMD  no readable tool_input.command
The hook classifies the targets with _hook-lib.sh's env_secret_path."""
import base64, json, os, re, shlex, sys
from urllib.parse import urlparse

def emit(recs):
    sys.stdout.buffer.write(b"".join(r.encode("utf-8", "replace") + b"\0" for r in recs))

try:
    payload = json.loads(sys.stdin.buffer.read())
    tool = str(payload.get("tool_name") or "")
    cmd = payload.get("tool_input", {}).get("command")
    if not isinstance(cmd, str) or not cmd.strip():
        raise ValueError("no command")
except Exception:
    emit(["NOCMD"])
    sys.exit(0)

try:  # relative isdir() checks resolve against the session cwd
    if isinstance(payload.get("cwd"), str) and os.path.isdir(payload["cwd"]):
        os.chdir(payload["cwd"])
except Exception:
    pass

MENTIONS_ENV = ".env" in cmd.lower()
TOP_CMD = cmd
targets, pairs, state = [], [], {"ask": False}
UNRES = re.compile(r"[$`*?\[{]")

def brace_expand(s, limit=64):
    m = re.search(r"\{([^{}]*,[^{}]*)\}", s)
    if not m:
        return [s]
    out = []
    for part in m.group(1).split(","):
        out.extend(brace_expand(s[:m.start()] + part + s[m.end():], limit))
        if len(out) >= limit:
            break
    return out[:limit]

def structural_ask():
    # "collect" = the shlex pass over PowerShell text: PS syntax won't always
    # parse as shell, so only explicit targets count there.
    if MENTIONS_ENV and not state.get("collect"):
        state["ask"] = True

MAX_DEPTH = 4   # nesting: bash -c, eval, cmd /c, powershell -c, xargs, find -exec

def too_deep(depth):
    """Past MAX_DEPTH the rest goes unread, so ask when .env is named, in
    the collect pass too: unlike PowerShell text misread as shell, the
    nesting is real, and an explicit target below it would go unseen."""
    if depth <= MAX_DEPTH:
        return False
    if MENTIONS_ENV:
        state["ask"] = True
    return True

def add(path):
    if not path:
        return
    for p in brace_expand(path):
        base = re.split(r"[/\\]", p)[-1]
        if UNRES.search(base):
            structural_ask()     # basename can't be known statically
        else:
            targets.append(p)

def win_path(p):  # MSYS /f/dev/... -> F:/dev/..., then ~ expansion
    p = re.sub(r"^/([a-zA-Z])/", lambda m: m.group(1).upper() + ":/", p)
    return os.path.expanduser(p)

def is_dir(p):
    try:
        return os.path.isdir(win_path(p))
    except Exception:
        return False

def nonopts(args):
    return [a for a in args if not a.startswith("-") or a == "-"]

def basename(p):
    return re.split(r"[/\\]", p.rstrip("/\\"))[-1]

# ---------------------------------------------------------------- code scans
LEFT_CH = set("./\\~:$-_")       # plus alnum: the old [\w./\\~:$-] class
RIGHT_CH = set(".-_")            # plus alnum: the old [\w.\-] class
DOT_ENV = re.compile(r"\.env", re.I)

def env_tokens(text, cap=512, edges=None):
    """Path-like tokens around each ".env", in linear time. The old PATHTOK
    regex (a starred char class before .env) backtracked quadratically on
    long whitespace-free blobs: 18.8 s on 60 KB. `edges`, if given, gets the
    char before and after each token (a * or ? there makes it a glob)."""
    out, last_end, n = [], -1, len(text)
    for m in DOT_ENV.finditer(text):
        s = m.start()
        if s < last_end:
            continue
        lo = s
        while lo > 0 and s - lo < cap and (text[lo - 1].isalnum() or text[lo - 1] in LEFT_CH):
            lo -= 1
        hi = m.end()
        while hi < n and hi - s < cap and (text[hi].isalnum() or text[hi] in RIGHT_CH):
            hi += 1
        out.append(text[lo:hi].rstrip("."))
        if edges is not None:
            edges.append(text[lo - 1:lo] + text[hi:hi + 1])
        last_end = hi
    return out

OBJ_ENV = re.compile(r"(?:^|[./])(?:process|meta|deno|bun)\.env\b", re.I)
CODE_VERBS = re.compile(r"write|append|\bcopy|\brename|\bunlink|\bremove|\btruncate|"
                        r"\bsymlink", re.I)
STD_WRITE = re.compile(r"std(?:out|err)\s*\.\s*write", re.I)   # console, not a file
STRLIT = re.compile(r"'(?:[^'\\\n]|\\.)*'|\"(?:[^\"\\\n]|\\.)*\"|`(?:[^`\\]|\\.)*`")
OPEN_MODE = re.compile(r"\bopen\s*\(\s*[^,()]{1,512},\s*(?:mode\s*=\s*)?['\"]([rwabxtU+]+)['\"]")

def code_writes(code):
    """Inline interpreter code writes a file: a write/append/copy/… verb
    (not stdout/stderr.write), open() with a w/a/x/+ mode, or a ">" inside a
    string literal (perl open(F, ">f"), shell-outs) — never a bare comparison
    like s.length > 0."""
    c = STD_WRITE.sub("", code)
    if CODE_VERBS.search(c):
        return True
    if any(">" in m.group(0) for m in STRLIT.finditer(c)):
        return True
    return any(set(m.group(1)) & set("wax+") for m in OPEN_MODE.finditer(c))

def scan_code(code):
    """Inline interpreter code: write verb AND a path-like token -> the
    tokens become targets (bash keeps only secret ones)."""
    if not code_writes(code):
        return
    for tok in env_tokens(code):
        if not OBJ_ENV.search(tok):
            add(tok)

# ------------------------------------------------------------- PowerShell
# Coarse rule (owner's choice, 2026-10-26): PowerShell text that holds any
# write-capable construct makes every .env name in it a write target, and
# bash asks when one is a secret (env_secret_path: .env.example and other
# templates, and .md/.ts/… names, don't count). Which argument is the target
# is never bound, so `Add-Content notes.md 'see .env.local'` asks too, while
# read-only text (Get-Content, Test-Path, Select-String, Get-ChildItem
# -Filter …) and text that names no secret stay silent.
#
# Constructs in the quote-blanked text (ps_code): a full write-cmdlet name
# anywhere (return Remove-Item x, Set-Alias z Remove-Item); a short alias,
# shell or copy tool at a command position (statement or pipeline start,
# after ( $( @( { = and the & / . call operators), with an optional Module\
# or path prefix and .exe; git mv / rm / checkout / checkout-index /
# restore / clean / stash (the subcommand within 256 chars); & or . on any
# operand (block, $var, string, script or exe path); a redirect (not 2>&1,
# > $null or >> $null); -OutFile.
PS_WRITE_FULL = (
    r"set-content|add-content|clear-content|out-file|tee-object|new-item|set-item|"
    r"clear-item|copy-item|move-item|rename-item|remove-item|export-\w+|"
    r"expand-archive|compress-archive|start-bitstransfer|start-process|"
    r"invoke-expression|invoke-command|start-transcript|set-alias|new-alias|import-alias|"
    r"add-type")
PS_WRITE_CMDS = (
    PS_WRITE_FULL + r"|sal|nal|ipal|"
    r"sc|ac|clc|tee|ni|si|cli|cp|cpi|copy|mv|mi|move|ren|rni|ri|rm|rmdir|rd|del|"
    r"erase|epcsv|epal|saps|start|iex|icm|"
    r"cmd|bash|sh|zsh|dash|ksh|wsl|pwsh|powershell|robocopy|xcopy")
# [^\S\n]*, not \s*: a run of newlines is a run of command positions, and \s*
# after each one rescanned the rest of the run (quadratic: 14.5 s at 8000).
PS_CMD_POS = r"(?:^|[;|{}(\n=]|&&)[^\S\n]*"
PS_PATH_PRE = r"(?:[^\s;|{}()'\"=&]*[\\/])?"     # Module\ or C:\path\ prefix
PS_WRITE_CODE = re.compile(
    PS_CMD_POS + r"(?:&\s*|\.\s+)?" + PS_PATH_PRE + r"(?:" + PS_WRITE_CMDS
    + r")(?:\.exe)?(?![\w.:-])"
    + r"|(?<![\w-])(?:" + PS_WRITE_FULL + r")(?![\w.:\\/-])"
    + r"|" + PS_CMD_POS + PS_PATH_PRE + r"git(?:\.exe)?\s[^\n;|&{}]{0,256}?(?<=\s)"
    + r"(?:mv|rm|checkout(?:-index)?|restore|clean|stash)(?![\w.-])"   # git SUB (bounded)
    + r"|" + PS_CMD_POS + r"(?:&|\.(?=\s))[^\S\n]*\S"         # & / . on any operand
    + r"|[*\d]?(?:>>|>(?!>))(?!\s*&\d)(?!\s*\$null(?![\w:]))"  # not 2>&1, > $null, >> $null
    + r"|(?<![\w-])-outf\w*",                                # -OutFile
    re.I)
# .NET, COM (Scripting.FileSystemObject, ADODB.Stream) and other write or
# run-code APIs, anywhere in the raw text; also a quoted or $variable member
# name, a type held in a variable ($t = [IO.File]; $t::WriteAllText), and a
# splatted OutFile key. .Replace( is FileInfo.Replace (it overwrites the
# destination), so a string .Replace( counts too: a coarse-rule false positive.
PS_WRITE_API = re.compile(
    r"file\]::['\"]?(?:write|append|copy|move|delete|replace|create|open|encrypt|decrypt)"
    r"|directory\]::['\"]?(?:move|delete)|(?:file|directory)\]::\$"   # ::'Name' / ::$name
    r"|filesystem\]::['\"]?(?:copy|move|delete|rename|write)"         # VisualBasic.FileIO
    r"|streamwriter|filestream|binarywriter|xmlwriter"
    r"|\.(?:copyto|moveto|delete|openwrite|createtext|appendtext|create|encrypt|decrypt"
    r"|replace|save|invoke(?:returnasis)?|addscript)\s*\(|downloadfile|extracttodirectory"
    r"|scriptblock\]::create|newscriptblock|invokescript|psdefaultparametervalues"
    r"|scripting\.filesystemobject|adodb\.stream"
    r"|\.(?:createtextfile|opentextfile|copyfile|movefile|deletefile|copyfolder|movefolder"
    r"|deletefolder|savetofile|saveas)\s*\("
    r"|\$\w+::['\"]?(?:write|append|copy|move|delete|replace|create|open)"
    r"|(?<![\w-])outfile['\"]?\s*="
    r"|(?<![\w-])(?:foreach-object|%)\s+(?:-m\w*\s+)?['\"]?"     # % Delete: a method call
    r"(?:delete|copyto|moveto|replace|encrypt|decrypt|create\w*|appendtext|openwrite|save)\b",
    re.I)
# PowerShell 5.1 reads U+2018-201B as ', U+201C-201E as " and U+2013-2015 as -
PS_UNI = {0x2018: "'", 0x2019: "'", 0x201A: "'", 0x201B: "'", 0x201C: '"',
          0x201D: '"', 0x201E: '"', 0x2013: "-", 0x2014: "-", 0x2015: "-"}
PS_HERE_OPEN = re.compile(r"@(['\"])[ \t\r]*\n")

def ps_code(cmd):
    """cmd with quoted strings, here-strings and comments blanked (to '' or
    a space) and `x escapes to _, so a > or a command name inside them is
    not code; a "…" one holding a $( … ) subexpression stays, as it runs.
    Linear: a terminator found missing is not searched for again."""
    out, i, n, missing = [], 0, len(cmd), {}
    def expandable(quote, body):
        # a "…" string runs its $( … ) subexpressions: keep such a body as code
        return " " + body + " " if quote == '"' and "$(" in body else "''"
    def find(end_mark, frm):
        if missing.get(end_mark, n + 1) <= frm:
            return -1
        k = cmd.find(end_mark, frm)
        if k == -1:
            missing[end_mark] = frm
        return k
    while i < n:
        c = cmd[i]
        m = PS_HERE_OPEN.match(cmd, i) if c == "@" else None
        if m:
            k = find("\n" + m.group(1) + "@", m.end() - 1)
            if k != -1:                     # @'…'@ / @"…"@
                out.append(expandable(m.group(1), cmd[m.end():k]))
                i = k + 3
                continue
        if c in "'\"":
            j = i + 1
            while j < n:
                if cmd[j] == "`" and c == '"':
                    j += 2
                    continue
                if cmd[j] == c:
                    if j + 1 < n and cmd[j + 1] == c:   # '' / "" doubling
                        j += 2
                        continue
                    break
                j += 1
            out.append(expandable(c, cmd[i + 1:j]))
            i = j + 1
            continue
        if c == "`":
            out.append("_")
            i += 2
            continue
        if c == "<" and cmd.startswith("#", i + 1):    # <# block comment #>
            k = find("#>", i + 2)
            i = n if k == -1 else k + 2
            out.append(" ")
            continue
        if c == "#" and (i == 0 or cmd[i - 1] in " \t\r\n;|{}(&"):
            k = cmd.find("\n", i)
            i = n if k == -1 else k
            continue
        if c == "$" and cmd.startswith("{", i + 1):     # ${any name}
            k = cmd.find("}", i)
            i = n if k == -1 else k + 1
            out.append("$v")
            continue
        out.append(c)
        i += 1
    return "".join(out)

def ps_writes(text):
    """Whether PowerShell text holds a write-capable construct: a write,
    move or delete cmdlet or alias, a redirect, -OutFile, Start-Process,
    iex / Invoke-Command / & or . on any operand, a nested shell, an
    external copy tool, git mv / rm / checkout / restore, a .NET or COM
    write API or $PSDefaultParameterValues. Smart quotes and dashes are
    folded to ASCII first, as PowerShell reads them."""
    text = text.translate(PS_UNI)
    return bool(PS_WRITE_API.search(text) or PS_WRITE_CODE.search(ps_code(text)))

def analyze_ps(cmd, depth=0):
    """The coarse PowerShell rule (see above), for the PowerShell tool's
    command and for code nested in pwsh / powershell -Command or
    -EncodedCommand: with a write-capable construct anywhere, every .env
    name in the text is a target (JS process.env and the like aside), and
    for nested code every one in the whole tool command too (Bash F=x.env;
    pwsh -c "Add-Content $F …"). A name a * or ? touches (*.env.example,
    .env.example*) is a glob that can match a secret, so it asks."""
    if too_deep(depth):
        return
    if ps_writes(cmd):
        edges = []
        toks = env_tokens(cmd, edges=edges)
        if depth and not state.get("top_done"):   # once: n nested pwsh x |TOP_CMD| was quadratic
            state["top_done"] = True
            toks += env_tokens(TOP_CMD, edges=edges)
        if any("*" in e or "?" in e for e in edges):
            structural_ask()
        for t in dict.fromkeys(toks):
            if not OBJ_ENV.search(t):
                add(t)

# -------------------------------------------------------------- bash parsing
HD = re.compile(r"(?<!<)<<(?!<)(-?)[ \t]*(['\"]?)([A-Za-z_]\w*)\2")

def strip_heredocs(text):
    """Cut heredoc bodies out (bash would never parse them as commands);
    the operator stays, its word becomes __HD<n>__ pointing at the body."""
    lines, out, bodies, i = text.split("\n"), [], [], 0
    while i < len(lines):
        found = []
        def repl(m):
            found.append((m.group(1) == "-", m.group(3), m.group(0)))
            return "<<__HD%d__" % (len(bodies) + len(found) - 1)
        new, j = HD.sub(repl, lines[i]), i + 1
        ok = True
        bodies_here = []
        for dash, delim, _ in found:
            body, closed = [], False
            while j < len(lines):
                cand = lines[j].lstrip("\t") if dash else lines[j]
                j += 1
                if cand.rstrip("\r") == delim:
                    closed = True
                    break
                body.append(lines[j - 1])
            if not closed:
                ok = False
                break
            bodies_here.append("\n".join(body))
        if found and ok:
            out.append(new)
            bodies.extend(bodies_here)
            i = j
        else:                      # unterminated: leave it to shlex
            out.append(lines[i])
            i += 1
    return "\n".join(out), bodies

PUNCT = set(";&|()<>\n")
OPS = re.compile(r"&>>|&>|>>|>\||>&|<<<|<<|<>|<&|\|&|&&|\|\||;;|[;&|()<>\n]")
SEPS = {";", ";;", "&", "&&", "||", "|", "|&", "(", ")", "\n"}
SIMPLE_WRAPPERS = {"command", "builtin", "exec", "nohup", "time", "{", "}", "!",
                   "then", "do", "else", "elif", "if", "while", "until", "chronic",
                   "unbuffer", "stdbuf"}
SHELLS = {"bash", "sh", "zsh", "dash", "ksh"}
INTERPS = {"python", "python3", "py", "node", "deno", "bun", "ruby", "perl", "php"}
WRITE_CMDS = {"touch", "rm", "unlink", "shred", "tee", "truncate", "cp", "mv", "ln",
              "install", "rsync", "dd"}

def strip_wrappers(args):
    args = list(args)
    while args:
        a = args[0]
        if a in SIMPLE_WRAPPERS or re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", a):
            args.pop(0)
            if a in ("time", "command", "stdbuf"):
                while args and args[0].startswith("-"):
                    args.pop(0)
        elif a in ("sudo", "doas"):
            args.pop(0)
            while args and args[0].startswith("-"):
                o = args.pop(0)
                if o in ("-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U") and args:
                    args.pop(0)
        elif a == "env":
            args.pop(0)
            while args and args[0].startswith("-"):
                o = args.pop(0)
                if o in ("-u", "-C", "--unset", "--chdir") and args:
                    args.pop(0)
                elif o in ("-S", "--split-string") and args:
                    args[:1] = shlex.split(args[0])
        elif a == "nice":
            args.pop(0)
            if args and args[0] == "-n" and len(args) > 1:
                del args[:2]
            elif args and args[0].startswith("-"):
                args.pop(0)
        elif a == "timeout":
            args.pop(0)
            while args and args[0].startswith("-"):
                o = args.pop(0)
                if o in ("-s", "-k", "--signal", "--kill-after") and args:
                    args.pop(0)
            if args:
                args.pop(0)                   # the duration
        elif a in ("npx", "bunx", "pnpx"):
            args.pop(0)
            while args and args[0].startswith("-"):
                o = args.pop(0)
                if o in ("-p", "--package") and args:
                    args.pop(0)
        elif a in ("pnpm", "yarn") and len(args) > 1 and args[1] in ("dlx", "exec"):
            del args[:2]
        else:
            break
    return args

def copy_like(rest, valued=()):
    dest, srcs, k = None, [], 0
    while k < len(rest):
        a = rest[k]
        if a in ("-t", "--target-directory") and k + 1 < len(rest):
            dest = rest[k + 1].rstrip("/") + "/"
            k += 2
            continue
        if a.startswith("--target-directory="):
            dest = a.split("=", 1)[1].rstrip("/") + "/"
            k += 1
            continue
        if a in valued and k + 1 < len(rest):
            k += 2
            continue
        if not a.startswith("-") or a == "-":
            srcs.append(a)
        k += 1
    if dest is None and srcs:
        dest = srcs.pop()
    if dest is None:
        return
    add(dest)
    if dest.endswith(("/", "\\")) or dest in (".", "..") or is_dir(dest):
        for s in srcs:              # each source lands at dest/<basename>
            add(dest.rstrip("/\\") + "/" + basename(s))
    else:
        for s in srcs:              # secret source onto a template, e.g. .env.example
            pairs.append(s + "\x01" + dest)

def add_glob(name):
    """A del / robocopy name: a wildcard one (.env*, *.env.*) also adds its
    literal .env part, so it counts as an explicit target in the collect
    pass too, where an unresolved basename doesn't ask."""
    add(name)
    if re.search(r"[*?]", basename(name)):
        for t in env_tokens(name):
            add(t)

def inline_codes(name, rest):
    """(codes, reads_stdin) for an interpreter invocation."""
    codes, positional = [], []
    k = 0
    while k < len(rest):
        a = rest[k]
        nxt = rest[k + 1] if k + 1 < len(rest) else None
        if name in ("python", "python3", "py"):
            if re.match(r"^-[A-Za-z]*c$", a) and nxt is not None:
                codes.append(nxt); return codes, False
            if a == "-m":
                return codes, False
        elif name in ("node", "bun"):
            if a in ("-e", "--eval", "-p", "--print", "-pe", "-ep") and nxt is not None:
                codes.append(nxt); return codes, False
            if a.startswith("--eval="):
                codes.append(a.split("=", 1)[1]); return codes, False
            if name == "bun" and a == "eval" and nxt is not None:
                codes.append(nxt); return codes, False
        elif name == "deno":
            if a == "eval" and nxt is not None:
                codes.append(nxt); return codes, False
        elif name in ("ruby", "perl"):
            if re.match(r"^-[A-Za-z.]*[eE]$", a) and nxt is not None:
                codes.append(nxt); k += 2; continue
        elif name == "php":
            if a == "-r" and nxt is not None:
                codes.append(nxt); return codes, False
        if not a.startswith("-") or a == "-":
            positional.append(a)
        k += 1
    if codes:
        return codes, False
    return codes, (not positional or positional[0] == "-"
                   or (name == "deno" and positional[:2] == ["run", "-"]))

def ps_codes(rest):
    codes, k, positional = [], 0, []
    while k < len(rest):
        a, lo = rest[k], rest[k].lower()
        nxt = rest[k + 1] if k + 1 < len(rest) else None
        if lo in ("-file", "-f"):
            return []
        if lo in ("-encodedcommand", "-enc", "-ec", "-e") and nxt is not None:
            try:
                codes.append(base64.b64decode(nxt).decode("utf-16-le"))
            except Exception:
                codes.append(nxt)
            return codes
        if lo.startswith("-c") and "-command".startswith(lo) and nxt is not None:
            return [" ".join(rest[k + 1:])]
        if not a.startswith("-"):
            positional.append(a)
        k += 1
    return [" ".join(positional)] if positional else []

def nested_shell(analyze, code, depth):
    """A nested shell's own code (bash -c, pwsh -Command, -EncodedCommand):
    a full analysis with structural asks on, in the collect pass too, since
    it is that shell's text, not PowerShell misread as shell."""
    prev = state.get("collect")
    state["collect"] = False
    try:
        analyze(code, depth)
    finally:
        state["collect"] = prev

def handle(words, stdin_texts, depth):
    if too_deep(depth):               # xargs / find -exec recurse here directly
        return
    args = strip_wrappers(words)
    if not args:
        return
    name = basename(args[0]).lower()
    if name.endswith(".exe"):
        name = name[:-4]
    rest = args[1:]
    if name in SHELLS:
        for k, a in enumerate(rest):
            if re.match(r"^-[A-Za-z]*c[A-Za-z]*$", a):
                code = next((x for x in rest[k + 1:] if not x.startswith("-")), None)
                if code is not None:
                    nested_shell(analyze_bash, code, depth + 1)
                return
        if not nonopts(rest) or nonopts(rest)[0] == "-":
            for s in stdin_texts:
                nested_shell(analyze_bash, s, depth + 1)
    elif name == "eval":
        analyze_bash(" ".join(rest), depth + 1)
    elif name in INTERPS:
        codes, reads_stdin = inline_codes(name, rest)
        if reads_stdin:
            codes += stdin_texts
        for c in codes:
            scan_code(c)
        if name == "perl" and any(re.match(r"^-[A-Za-z]*i", a) for a in rest):
            for a in nonopts(rest):
                add(a)
    elif name in ("powershell", "pwsh"):
        for c in ps_codes(rest) + (stdin_texts if "-" in rest else []):
            nested_shell(analyze_ps, c, depth + 1)
    elif name == "cmd":
        for k, a in enumerate(rest):
            if a.lower() in ("/c", "/k", "/r", "//c", "//k", "//r"):   # // from Git Bash
                # cmd text: "\" is a path separator there, not an escape
                analyze_bash(" ".join(rest[k + 1:]), depth + 1, ps_text=True)
                break
    elif name in ("copy", "xcopy", "move", "ren", "rename"):
        # cmd builtins (also PowerShell's copy/move/ren aliases in the collect
        # pass); /Y-style switches are not operands
        copy_like([a for a in rest if not a.startswith("/")])
    elif name in ("del", "erase"):
        for a in rest:
            if not a.startswith("/"):
                add_glob(a)
    elif name == "robocopy":
        # robocopy SRC DST [FILE…] [/opts]: each FILE (and each name after
        # /IF) is a file written into DST
        k = 0
        while k < len(rest) and not rest[k].startswith("/"):
            k += 1
        files, inc = rest[2:k], False
        for a in rest[k:]:
            if a.startswith("/"):
                inc = a.lower() == "/if"
            elif inc:
                files.append(a)
        for f in files:
            add_glob(f)
    elif name in ("tee", "truncate", "touch", "rm", "unlink", "shred"):
        for a in nonopts(rest):
            add(a)
    elif name in ("cp", "mv", "install"):
        copy_like(rest, ("-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group"))
    elif name == "ln":
        copy_like(rest, ("-S", "--suffix"))
    elif name == "rsync":
        copy_like(rest, ("-e", "--rsh", "--exclude", "--include", "--filter", "-f",
                         "--files-from", "--exclude-from", "--include-from",
                         "--rsync-path", "--port", "--chmod", "--chown",
                         "--timeout", "--bwlimit", "--backup-dir", "--partial-dir",
                         "--temp-dir", "-T"))
        for a in rest:
            if a.startswith("--log-file="):
                add(a.split("=", 1)[1])
    elif name in ("sed", "gsed"):
        if any(re.match(r"^-[A-Za-z]*i", a) or a.startswith("--in-place") for a in rest):
            for a in nonopts(rest):   # includes the script; the classifier filters it
                add(a)
    elif name in ("awk", "gawk"):
        flat = " ".join(rest)
        if re.search(r"(^|\s)(-i\s*inplace|--include[= ]inplace)\b", flat):
            for a in nonopts(rest):
                if a != "inplace":
                    add(a)
    elif name == "dd":
        for a in rest:
            if a.startswith("of="):
                add(a[3:])
    elif name == "curl":
        remote = False
        for k, a in enumerate(rest):
            nxt = rest[k + 1] if k + 1 < len(rest) else None
            if a in ("-o", "--output") or re.match(r"^-[A-Za-z]*o$", a):
                if nxt:
                    add(nxt)
            elif a.startswith("--output="):
                add(a.split("=", 1)[1])
            elif re.match(r"^-o.+", a):
                add(a[2:])
            elif a in ("-O", "--remote-name", "--remote-name-all") or re.match(r"^-[A-Za-z]*O[A-Za-z]*$", a):
                remote = True
        if remote:
            for a in rest:
                if "://" in a:
                    add(basename(urlparse(a).path))
    elif name == "wget":
        named = False
        for k, a in enumerate(rest):
            nxt = rest[k + 1] if k + 1 < len(rest) else None
            if a in ("-O", "--output-document") and nxt:
                add(nxt); named = True
            elif a.startswith("--output-document="):
                add(a.split("=", 1)[1]); named = True
            elif re.match(r"^-O.+", a):
                add(a[2:]); named = True
        if not named:
            for a in rest:
                if "://" in a:
                    add(basename(urlparse(a).path))
    elif name in ("vercel", "vc"):
        valued = ("--environment", "--git-branch", "--cwd", "--token", "-t",
                  "--scope", "-S", "-A", "--local-config", "-Q", "--global-config")
        pos, opts, k = [], {}, 0
        while k < len(rest):
            a = rest[k]
            if a in valued and k + 1 < len(rest):
                opts[a] = rest[k + 1]
                k += 2
                continue
            if a.startswith("--") and "=" in a:
                key, val = a.split("=", 1)
                opts[key] = val
            elif a in ("--prod", "--production"):
                opts["--environment"] = "production"
            elif not a.startswith("-"):
                pos.append(a)
            k += 1
        cwd = opts["--cwd"].rstrip("/") + "/" if opts.get("--cwd") else ""
        if pos[:2] == ["env", "pull"]:          # writes [file], default .env.local
            add(cwd + (pos[2] if len(pos) > 2 else ".env.local"))
        elif pos[:1] == ["pull"]:               # writes .vercel/.env.<target>.local
            add(cwd + ".vercel/.env.%s.local" % opts.get("--environment", "development"))
    elif name == "git":
        # git [-C dir] [-c k=v] … SUB: mv moves (sources and destination are
        # targets), rm deletes, checkout … [-- PATHS] and restore PATHS
        # overwrite their paths (checkout without --: every operand, so a
        # branch name is a harmless extra target)
        k = 0
        while k < len(rest) and rest[k].startswith("-"):
            k += 2 if rest[k] in ("-C", "-c", "--git-dir", "--work-tree", "--namespace",
                                  "--config-env", "--attr-source", "--super-prefix") else 1
        sub, args = (rest[k], rest[k + 1:]) if k < len(rest) else ("", [])
        if sub == "stash":            # stash [push] [-m MSG] [--] PATHS; others take no paths
            if args[:1] == ["push"]:
                args = args[1:]
            elif args and not args[0].startswith("-"):
                args = []
        if sub in ("mv", "rm", "checkout-index"):
            paths = nonopts(args)
        elif sub in ("clean", "stash"):
            paths, j = [], 0
            while j < len(args):
                a = args[j]
                if a in ("-e", "--exclude", "-m", "--message"):
                    j += 1                    # its value
                elif a == "--":
                    paths += args[j + 1:]
                    break
                elif not a.startswith("-"):
                    paths.append(a)
                j += 1
        elif sub == "checkout":
            paths = args[args.index("--") + 1:] if "--" in args else nonopts(args)
        elif sub == "restore":
            paths, j = [], 0
            while j < len(args):
                a = args[j]
                if a == "--":
                    paths += args[j + 1:]
                    break
                if a in ("-s", "--source"):
                    j += 1                    # its REF
                elif not a.startswith("-"):
                    paths.append(a)
                j += 1
        else:
            paths = []
        for p in paths:
            add(p)
    elif name == "xargs":
        k = 0
        while k < len(rest) and rest[k].startswith("-"):
            a = rest[k]
            k += 2 if a in ("-I", "-n", "-L", "-l", "-P", "-s", "-d", "-E", "-e", "-a",
                            "--max-args", "--delimiter", "--arg-file", "--max-procs",
                            "--replace") else 1
        inner = rest[k:]
        if inner:
            handle(inner, [], depth + 1)
            core = strip_wrappers(inner)
            if core and basename(core[0]).lower() in WRITE_CMDS:
                structural_ask()      # its file names arrive on stdin
    elif name == "find":
        k = 0
        while k < len(rest):
            a = rest[k]
            if a in ("-exec", "-execdir", "-ok", "-okdir"):
                inner = []
                k += 1
                while k < len(rest) and rest[k] not in (";", "+"):
                    inner.append(rest[k]); k += 1
                handle(inner, [], depth + 1)
            elif a in ("-fprint", "-fprint0", "-fprintf", "-fls") and k + 1 < len(rest):
                add(rest[k + 1])
            elif a == "-delete":
                for j, b in enumerate(rest):
                    if b in ("-name", "-iname", "-path", "-ipath", "-wholename") and j + 1 < len(rest):
                        add(rest[j + 1])
            k += 1

def analyze_bash(text, depth=0, ps_text=False):
    if too_deep(depth):
        return
    text, bodies = strip_heredocs(text)
    try:
        lex = shlex.shlex(text, posix=True, punctuation_chars=";&|()<>\n")
        lex.whitespace = " \t\r"
        lex.whitespace_split = True
        lex.commenters = ""   # shlex would cut "a#b > .env" at the "#"; bash doesn't
        if ps_text:
            lex.escape = ""   # PowerShell: "\" is a path separator, not an escape
        raw = list(lex)
    except ValueError:
        if ".env" in text.lower() or depth == 0:
            structural_ask()
        return
    tokens = []
    for tok in raw:
        if tok and all(c in PUNCT for c in tok):
            tokens.extend(("op", m) for m in OPS.findall(tok))
        else:
            tokens.append(("w", tok))
    words, stdin_texts, i = [], [], 0
    while i < len(tokens):
        kind, tok = tokens[i]
        nxt = tokens[i + 1] if i + 1 < len(tokens) else ("", "")
        if kind == "w":
            words.append(tok)
        elif tok in SEPS:
            if words:
                handle(words, stdin_texts, depth)
            words, stdin_texts = [], []
        elif ">" in tok:                       # write redirect
            if words and words[-1].isdigit():  # fd number of 2>file
                words.pop()
            if nxt[0] == "w":
                if not (tok == ">&" and (nxt[1].isdigit() or nxt[1] == "-")):
                    add(nxt[1])                # (>&2 is fd duplication, not a file)
                i += 1
        elif "<" in tok:                       # read redirect / heredoc / herestring
            if words and words[-1].isdigit():
                words.pop()
            if nxt[0] == "w":
                m = re.match(r"^__HD(\d+)__$", nxt[1])
                if tok == "<<" and m and int(m.group(1)) < len(bodies):
                    stdin_texts.append(bodies[int(m.group(1))])
                elif tok == "<<<":
                    stdin_texts.append(nxt[1])
                i += 1
        i += 1
    if words:
        handle(words, stdin_texts, depth)

try:
    if tool == "PowerShell":
        analyze_ps(cmd)
        # External commands run from PowerShell (vercel env pull, python -c,
        # cp/mv, cmd /c …): the shell walker, collecting explicit targets only.
        state["collect"] = True
        analyze_bash(cmd, ps_text=True)
        state["collect"] = False
    else:
        analyze_bash(cmd)
except Exception:
    state["ask"] = True   # extractor bug: the payload passed the fast exit, so ask

if state["ask"]:
    emit(["ASK"])
else:
    emit(["OK"] + ["T" + t for t in targets] + ["P" + p for p in pairs])
