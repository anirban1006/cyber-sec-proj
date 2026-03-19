"""
John the Ripper GUI - Flask Backend
=====================================
Runs real john commands and streams output to the browser via SSE.
"""

import os
import re
import json
import time
import subprocess
import threading
import tempfile
from flask import Flask, render_template, request, jsonify, Response, stream_with_context

app = Flask(__name__)

# ── Global session state ──────────────────────────────────────────────────────
session = {
    "process": None,
    "running": False,
    "output_lines": [],
    "cracked": [],
    "lock": threading.Lock(),
}


# ─────────────────────────────────────────────────────────────────────────────
# Helpers
# ─────────────────────────────────────────────────────────────────────────────

def john_path():
    """Return the john binary path, checking common locations."""
    for p in [r"C:\Users\User\Downloads\john-1.9.0-jumbo-1-win64\john-1.9.0-jumbo-1-win64\run\john.exe",
    "john",]:
        try:
            result = subprocess.run([p, "--version"], capture_output=True, text=True, timeout=5)
            if result.returncode == 0 or "John" in (result.stdout + result.stderr):
                return p
        except FileNotFoundError:
            continue
    return None


def parse_cracked(line):
    """
    Try to extract a cracked username:password pair from a john output line.
    John formats:  password         (user)
                   password         (user:field)
    """
    m = re.match(r'^(.+?)\s+\((.+?)\)', line.strip())
    if m:
        return {"password": m.group(1).strip(), "user": m.group(2).strip()}
    return None


def build_command(john_bin, hash_file, data):
    """Build the john CLI command from the form data dict."""
    mode      = data.get("mode", "wordlist")
    fmt       = data.get("format", "")
    wordlist  = data.get("wordlist", "/usr/share/wordlists/rockyou.txt")
    rules     = data.get("rules", "")
    mask      = data.get("mask", "")
    min_len   = data.get("min_len", "4")
    max_len   = data.get("max_len", "8")

    cmd = [john_bin]

    if fmt and fmt != "auto":
        cmd.append(f"--format={fmt}")

    if mode == "wordlist":
        cmd.append(f"--wordlist={wordlist}")
        if rules and rules != "none":
            cmd.append(f"--rules={rules}")

    elif mode == "brute":
        if mask:
            cmd.append(f"--mask={mask}")
        else:
            # Build a mask from charset selections
            charset_map = {
                "lower":  "?l",
                "upper":  "?u",
                "digit":  "?d",
                "symbol": "?s",
            }
            charsets = data.get("charsets", ["lower", "digit"])
            chars = "".join(charset_map[c] for c in charsets if c in charset_map)
            if not chars:
                chars = "?l?d"
            length = int(max_len)
            cmd.append(f"--mask={''.join([chars] * length)}")
            cmd += [f"--min-length={min_len}", f"--max-length={max_len}"]

    else:  # incremental
        cmd.append("--incremental")

    cmd.append(hash_file)
    return cmd


# ─────────────────────────────────────────────────────────────────────────────
# Routes
# ─────────────────────────────────────────────────────────────────────────────

@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/check_john")
def check_john():
    p = john_path()
    if not p:
        return jsonify({"installed": False, "message": "John the Ripper not found."})
    try:
        r = subprocess.run([p, "--help"], capture_output=True, text=True, timeout=5)
        output = r.stdout + r.stderr
        version = output.splitlines()[0] if output else "John the Ripper (Windows build)"
        return jsonify({"installed": True, "path": p, "version": version})
    except Exception as e:
        return jsonify({"installed": False, "message": str(e)})


@app.route("/api/start", methods=["POST"])
def start():
    """Start a john cracking session."""
    data = request.get_json()

    with session["lock"]:
        if session["running"]:
            return jsonify({"ok": False, "error": "A session is already running."})

    john_bin = john_path()
    if not john_bin:
        return jsonify({"ok": False, "error": "John the Ripper is not installed."})

    hashes_raw = data.get("hashes", "").strip()
    if not hashes_raw:
        return jsonify({"ok": False, "error": "No hashes provided."})

    # Write hashes to a temp file
    tmp = tempfile.NamedTemporaryFile(mode="w", suffix=".txt", delete=False)
    tmp.write(hashes_raw + "\n")
    tmp.flush()
    tmp.close()
    hash_file = tmp.name

    cmd = build_command(john_bin, hash_file, data)

    with session["lock"]:
        session["running"]      = True
        session["output_lines"] = [f"$ {' '.join(cmd)}"]
        session["cracked"]      = []

    def run():
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            )
            with session["lock"]:
                session["process"] = proc

            for line in proc.stdout:
                line = line.rstrip()
                if not line:
                    continue
                with session["lock"]:
                    session["output_lines"].append(line)
                    parsed = parse_cracked(line)
                    if parsed:
                        session["cracked"].append(parsed)

            proc.wait()
            with session["lock"]:
                session["output_lines"].append(
                    f"[done] Exit code: {proc.returncode}. "
                    f"{len(session['cracked'])} password(s) cracked."
                )
                session["running"] = False
                session["process"] = None
        except Exception as e:
            with session["lock"]:
                session["output_lines"].append(f"[error] {e}")
                session["running"] = False
        finally:
            try:
                os.unlink(hash_file)
            except OSError:
                pass

    threading.Thread(target=run, daemon=True).start()
    return jsonify({"ok": True, "command": " ".join(cmd)})


@app.route("/api/stop", methods=["POST"])
def stop():
    """Kill the running john process."""
    with session["lock"]:
        proc = session.get("process")
        if proc:
            proc.terminate()
        session["running"] = False
        session["output_lines"].append("[stopped] Session terminated by user.")
    return jsonify({"ok": True})


@app.route("/api/status")
def status():
    """Return current session state as JSON (poll-based)."""
    with session["lock"]:
        return jsonify({
            "running": session["running"],
            "lines":   list(session["output_lines"]),
            "cracked": list(session["cracked"]),
        })


@app.route("/api/stream")
def stream():
    """Server-Sent Events stream of new output lines."""
    last_idx = int(request.args.get("from", 0))

    def generate():
        idx = last_idx
        while True:
            with session["lock"]:
                lines = session["output_lines"]
                while idx < len(lines):
                    payload = json.dumps({"line": lines[idx], "idx": idx})
                    yield f"data: {payload}\n\n"
                    idx += 1
                if not session["running"] and idx >= len(lines):
                    yield "data: {\"done\": true}\n\n"
                    return
            time.sleep(0.25)

    return Response(
        stream_with_context(generate()),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.route("/api/show", methods=["POST"])
def show():
    """
    Run  john --show  on provided hashes to dump already-cracked entries
    from john's pot file.
    """
    data = request.get_json()
    hashes_raw = data.get("hashes", "").strip()
    if not hashes_raw:
        return jsonify({"ok": False, "error": "No hashes."})

    john_bin = john_path()
    if not john_bin:
        return jsonify({"ok": False, "error": "John not found."})

    tmp = tempfile.NamedTemporaryFile(mode="w", suffix=".txt", delete=False)
    tmp.write(hashes_raw + "\n")
    tmp.flush()
    tmp.close()

    fmt = data.get("format", "")
    cmd = [john_bin, "--show"]
    if fmt and fmt != "auto":
        cmd.append(f"--format={fmt}")
    cmd.append(tmp.name)

    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        results = []
        for line in (r.stdout + r.stderr).splitlines():
            p = parse_cracked(line)
            if p:
                results.append(p)
        return jsonify({"ok": True, "cracked": results, "output": r.stdout + r.stderr})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)})
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


if __name__ == "__main__":
    app.run(debug=True, threaded=True, host="0.0.0.0", port=5000)