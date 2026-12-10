"""Mutation check for lib/recur/billing.ak.

Each mutation weakens one rule. A mutation is CAUGHT when `aiken check`
then fails; MISS means no test guards that rule. Usage: python3 scripts/mutate.py .   (or `just -f on-chain/Justfile mutate`)
"""
import re, subprocess, sys, pathlib

root = pathlib.Path(sys.argv[1])
f = root / "lib/recur/billing.ak"
orig = f.read_text()

def norm(s):  # collapse whitespace so mutations survive `aiken fmt`
    return re.sub(r"\s+", " ", s)

MUTATIONS = {
    "P1 merchant auth": ("authorization.is_authorized(d.merchant, extra_signatories, withdrawals)", "True"),
    "P2 well-formed": ("expect well_formed(d) expect InlineDatum", "expect InlineDatum"),
    "P3 k continuations": ("list.length(continuations) >= k", "list.length(continuations) >= 1"),
    "P3 remainder": (">= still_locked", ">= 0"),
    "P3 clean output": ("is_clean(o, d) &&", ""),
    "P3 lower bound": ("let t = earliest(validity_range)", "let t = latest(validity_range)"),
    "P3 exclusive lower": ("lo + 1", "lo"),
    "C1 subscriber auth": ("authorization.is_authorized(d.subscriber, extra_signatories, withdrawals)", "True"),
    "C2 tag": ("&& o.datum == InlineDatum(own_ref)", ""),
    "C2 upper bound": ("let t = latest(validity_range)", "let t = earliest(validity_range)"),
    "C2 exclusive upper": ("hi - 1", "hi"),
    "C2 amount": (") >= due", ") >= 0"),
    "C3 malformed escape": ("if !well_formed(d) { True }", "if !well_formed(d) { False }"),
}

def pattern(a):  # tokens of `a`, any whitespace between them
    return r"\s*".join(re.escape(t) for t in re.findall(r"\w+|\S", a))

ok = True
try:
    for name, (a, b) in MUTATIONS.items():
        mutated, n = re.subn(pattern(a), lambda m: b, orig, count=1)
        if n == 0:
            print(f"NOOP   {name}: pattern not found"); ok = False; continue
        f.write_text(mutated)
        r = subprocess.run(["aiken", "check"], cwd=root, capture_output=True, text=True)
        out = r.stdout + r.stderr
        failed = re.findall(r'"title": "([^"]+)",\s*"status": "fail"', out)
        if r.returncode == 0:
            print(f"MISS   {name}"); ok = False
        elif not failed:
            print(f"BROKE  {name}: did not compile"); ok = False
        else:
            print(f"CAUGHT {name}: {', '.join(failed[:3])}")
finally:
    f.write_text(orig)
sys.exit(0 if ok else 1)
