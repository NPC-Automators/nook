#!/usr/bin/env python3
"""Nook deploy watchdog — CARD-FREE. GitHub connector bebohar hoy na.

SSH read-only deploy key diye git fetch: onno agent main-e push korlei
10 second-er moddhe detect, changed file live dir-e apply, dorkar hole
build+restart, verify. Setup (ekbar): deploy key-er public key GitHub
repo Settings -> Deploy keys-e add (read-only). Key na thakle loop
chupchap opekkha kore, card pathay na.
"""
import fcntl, json, os, re, shutil, subprocess, sys, time
from datetime import datetime, timezone

NOOK = "/home/hatch/workspace/nook"
CHECKOUT = "/home/hatch/workspace/nook-deploy-checkout"
KEY = os.path.join(NOOK, ".deploy-key")
STATE = os.path.join(NOOK, ".deploy-state.json")
LOG = os.path.join(NOOK, ".deploy-watch.log")
REMOTE = "git@ssh.github.com:cocthree494-sudo/nook.git"
SSH_CMD = (f"ssh -i {KEY} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new "
           f"-o UserKnownHostsFile={NOOK}/.deploy-known-hosts "
           f"-o ProxyCommand='nc -X connect -x hatch-egress-proxy:3128 %h %p' "
           f"-o ConnectTimeout=15")
PROTECTED = [re.compile(p) for p in (
    r"^\.live-", r"^\.deploy-", r"^deploy-watch\.py$", r"^watchdog-live\.sh$",
    r"^systemd/", r"^backend/nook\.db", r"^backend/uploads/", r"^backups/",
    r"^scan/", r"(^|/)\.env", r"\.db(-wal|-shm)?$",
)]


def log(msg):
    with open(LOG, "a") as f:
        f.write(f"{datetime.now(timezone.utc).isoformat()} {msg}\n")


def git(*args, cwd=CHECKOUT, timeout=120):
    env = dict(os.environ, GIT_SSH_COMMAND=SSH_CMD)
    r = subprocess.run(["git", *args], cwd=cwd, env=env,
                       capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {r.stderr.strip()[:300]}")
    return r.stdout.strip()


def ensure_checkout():
    if os.path.isdir(os.path.join(CHECKOUT, ".git")):
        return True
    if not os.path.exists(KEY):
        return False
    env = dict(os.environ, GIT_SSH_COMMAND=SSH_CMD)
    r = subprocess.run(["git", "clone", "--branch", "main", REMOTE, CHECKOUT],
                       env=env, capture_output=True, text=True, timeout=600)
    if r.returncode != 0:
        global _last_wait_log
        if time.time() - globals().get("_last_wait_log", 0) > 300:
            _last_wait_log = time.time()
            log(f"WAITING clone fail (deploy key GitHub-e add hoyeche?): {r.stderr.strip()[:200]}")
        shutil.rmtree(CHECKOUT, ignore_errors=True)
        return False
    log("checkout cloned")
    return True


def pid_on_port(port):
    r = subprocess.run(["ss", "-ltnp"], capture_output=True, text=True)
    for line in r.stdout.splitlines():
        if f":{port} " in line:
            m = re.search(r"pid=(\d+)", line)
            if m:
                return int(m.group(1))
    return None


def curl_code(url):
    r = subprocess.run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}",
                        "--max-time", "15", url], capture_output=True, text=True)
    return r.stdout.strip()


def restart_backend():
    pid = pid_on_port(3001)
    if pid:
        os.kill(pid, 15); time.sleep(2)
    env = dict(os.environ)
    with open(os.path.join(NOOK, ".live-env")) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    env["PORT"] = "3001"
    with open("/tmp/nook-backend.log", "ab") as lf:
        subprocess.Popen(["./target/release/nook-backend"],
                         cwd=os.path.join(NOOK, "backend"), env=env,
                         stdout=lf, stderr=lf, start_new_session=True)
    for _ in range(15):
        time.sleep(2)
        if curl_code("http://127.0.0.1:3001/health") == "200":
            return True
    return False


def restart_frontend():
    pid = pid_on_port(3000)
    if pid:
        os.kill(pid, 15); time.sleep(1)
    env = dict(os.environ, TRUST_PROXY="loopback", PORT="3000",
               BACKEND_URL="http://127.0.0.1:3001")
    with open("/tmp/nook-frontend.log", "ab") as lf:
        subprocess.Popen(["node", "server.mjs"], cwd=NOOK, env=env,
                         stdout=lf, stderr=lf, start_new_session=True)
    for _ in range(10):
        time.sleep(2)
        if curl_code("http://127.0.0.1:3000/") == "200":
            return True
    return False


def save_state(sha):
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump({"deployed_sha": sha}, f)
    os.replace(tmp, STATE)


def run_once():
    lock = open(os.path.join(NOOK, ".deploy-watch.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    if not ensure_checkout():
        return
    git("fetch", "origin", "main", timeout=60)
    head = git("rev-parse", "origin/main")
    state = json.load(open(STATE)) if os.path.exists(STATE) else {}
    old = state.get("deployed_sha")
    if old == head:
        return
    msg = git("log", "-1", "--format=%s", head)
    if old:
        diff = git("diff", "--name-status", old, head)
    else:
        diff = git("diff", "--name-status", head + "^!", ) if False else \
            "\n".join("A\t" + p for p in git("ls-tree", "-r", "--name-only", head).splitlines())
    changed, deleted = [], []
    for line in diff.splitlines():
        parts = line.split("\t")
        status, path = parts[0], parts[-1]
        if any(rx.search(path) for rx in PROTECTED):
            continue
        (deleted if status.startswith("D") else changed).append(path)
    log(f"DEPLOY start {(old or 'none')[:8]} -> {head[:8]} \"{msg}\" "
        f"changed={len(changed)} deleted={len(deleted)}")
    git("checkout", "-f", head)
    backend_changed = frontend_changed = False
    for p in changed:
        src, dest = os.path.join(CHECKOUT, p), os.path.join(NOOK, p)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.copy2(src, dest)
        if p.startswith("backend/"):
            backend_changed = True
        if p.startswith("public/") or p == "server.mjs":
            frontend_changed = True
    for p in deleted:
        dest = os.path.join(NOOK, p)
        if os.path.isfile(dest):
            os.remove(dest)
            if p.startswith("backend/"):
                backend_changed = True
            if p.startswith("public/") or p == "server.mjs":
                frontend_changed = True
    ok = True
    if backend_changed:
        env = dict(os.environ, PATH="/home/hatch/.cargo/bin:" + os.environ["PATH"])
        r = subprocess.run(["cargo", "build", "--release"],
                           cwd=os.path.join(NOOK, "backend"), env=env,
                           capture_output=True, text=True, timeout=1800)
        ok = r.returncode == 0
        log(f"  cargo build --release {'OK' if ok else 'FAILED'}")
        if not ok:
            log("  build tail: " + "\n".join(r.stderr.splitlines()[-15:]))
        elif not restart_backend():
            ok = False; log("  backend restart FAILED")
    if frontend_changed and not restart_frontend():
        ok = False; log("  frontend restart FAILED")
    site = curl_code("https://nook.npcautomators.com/")
    health = curl_code("http://127.0.0.1:3001/health")
    save_state(head)  # build fail holeo state agay: loop noy, porer push-e fix
    status = "DEPLOYED" if ok and site == "200" else "FAILED"
    log(f"{status} {head[:8]} files={len(changed)} deleted={len(deleted)} "
        f"backend={backend_changed} frontend={frontend_changed} site={site} health={health}")


if __name__ == "__main__":
    interval = 10
    if len(sys.argv) > 1 and sys.argv[1] == "--loop":
        if len(sys.argv) > 2:
            interval = int(sys.argv[2])
        log(f"LOOP start interval={interval}s (SSH deploy key, card-free)")
        while True:
            try:
                run_once()
            except Exception as e:
                log(f"ERROR {e}")
            time.sleep(interval)
    else:
        run_once()
