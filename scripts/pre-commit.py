import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time


def gate_timeout():
    if os.environ.get("SURETY_L1_GATE_SELF_TEST") == "1":
        return float(os.environ.get("SURETY_L1_TIMEOUT", "170"))
    return 170


DEPENDENCIES = (
    "node_modules",
    "apps/cli/node_modules",
    "apps/web/node_modules",
    "apps/worker/node_modules",
    "packages/api/node_modules",
    "packages/db/node_modules",
)
FLOORS = {"lines": 90.0, "functions": 90.0}


def environment(temporary):
    env = {
        key: os.environ[key]
        for key in ("PATH", "HOME", "LANG", "LC_ALL", "DEVELOPER_DIR", "SDKROOT")
        if key in os.environ
    }
    env.update({key: value for key, value in os.environ.items() if key.startswith("GIT_")})
    env.update(
        CI="1",
        NODE_ENV="test",
        TMPDIR=str(temporary / "tmp"),
        XDG_CACHE_HOME=str(temporary / "cache"),
        BUN_INSTALL_CACHE_DIR=str(temporary / "bun-cache"),
    )
    for name in ("tmp", "cache", "bun-cache"):
        (temporary / name).mkdir()
    return env


def run(args, cwd, env, deadline, capture=False):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("L1 gate exceeded its total time limit")
    print("pre-commit: " + " ".join(map(str, args)), flush=True)
    command_env = dict(env)
    if args[0] in ("git", "gitleaks"):
        command_env.update({key: value for key, value in os.environ.items() if key.startswith("GIT_")})
    child = subprocess.Popen(
        args,
        cwd=cwd,
        env=command_env,
        start_new_session=True,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.STDOUT if capture else None,
        text=True,
    )
    try:
        output, _ = child.communicate(timeout=remaining)
        if child.returncode:
            if output:
                print(output, end="", file=sys.stderr, flush=True)
            raise subprocess.CalledProcessError(child.returncode, args)
        return output or ""
    finally:
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            pass
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()


def link_dependencies(source, target, root, snapshot):
    root = root.resolve()
    snapshot = snapshot.resolve()
    if not source.is_dir():
        raise RuntimeError(f"Missing installed dependencies: {source}")
    target.mkdir(parents=True, exist_ok=True)
    for entry in source.iterdir():
        if entry.name.startswith(".") and entry.name not in (".bin", ".bun"):
            continue
        destination = target / entry.name
        if entry.name.startswith("@") and entry.is_dir():
            link_dependencies(entry, destination, root, snapshot)
            continue
        resolved = entry.resolve()
        if resolved.is_relative_to(root) and "node_modules" not in resolved.relative_to(root).parts:
            resolved = snapshot / resolved.relative_to(root)
        destination.symlink_to(resolved, target_is_directory=entry.is_dir())


def check_coverage_lcov(path):
    if not path.is_file() or path.stat().st_size == 0:
        raise RuntimeError(f"Missing LCOV report: {path}")
    records = 0
    lf = lh = fnf = fnh = 0
    cur_lf = cur_lh = cur_fnf = cur_fnh = 0
    in_record = False
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if line.startswith("SF:"):
            in_record = True
            cur_lf = cur_lh = cur_fnf = cur_fnh = 0
        elif in_record and line.startswith("LF:"):
            cur_lf = int(line[3:])
        elif in_record and line.startswith("LH:"):
            cur_lh = int(line[3:])
        elif in_record and line.startswith("FNF:"):
            cur_fnf = int(line[4:])
        elif in_record and line.startswith("FNH:"):
            cur_fnh = int(line[4:])
        elif in_record and line == "end_of_record":
            if cur_lf < 0 or cur_lh < 0 or cur_lh > cur_lf:
                raise RuntimeError(f"Malformed line coverage counts in {path}")
            if cur_fnf < 0 or cur_fnh < 0 or cur_fnh > cur_fnf:
                raise RuntimeError(f"Malformed function coverage counts in {path}")
            records += 1
            lf += cur_lf
            lh += cur_lh
            fnf += cur_fnf
            fnh += cur_fnh
            in_record = False
    if records == 0 or lf == 0 or fnf == 0:
        raise RuntimeError(f"Empty LCOV coverage report: {path}")
    lines_pct = (lh / lf) * 100
    funcs_pct = (fnh / fnf) * 100
    if lines_pct < FLOORS["lines"]:
        raise RuntimeError(
            f"Aggregate line coverage {lines_pct:.2f}% ({lh}/{lf}) is below {FLOORS['lines']}%"
        )
    if funcs_pct < FLOORS["functions"]:
        raise RuntimeError(
            f"Aggregate function coverage {funcs_pct:.2f}% ({fnh}/{fnf}) is below {FLOORS['functions']}%"
        )
    print(
        f"lcov coverage: lines={lines_pct:.2f}% ({lh}/{lf}), "
        f"functions={funcs_pct:.2f}% ({fnh}/{fnf}), files={records}",
        flush=True,
    )


def self_test():
    with tempfile.TemporaryDirectory() as directory:
        base = Path(directory)
        root = base / "repo"
        snapshot = base / "snapshot"
        source = root / "node_modules"
        (source / ".cache").mkdir(parents=True)
        (source / ".bin").mkdir()
        (source / "package").mkdir()
        (root / "workspace").mkdir(parents=True)
        (root / "workspace" / "index.js").write_text("staged")
        (snapshot / "workspace").mkdir(parents=True)
        (source / "package" / "index.js").write_text("dependency")
        (source / "local-package").symlink_to(root / "workspace", target_is_directory=True)
        (source / ".cache" / "secret").write_text("ignored")
        (source / ".bin" / "tool").write_text("binary")
        link_dependencies(source, snapshot / "node_modules", root, snapshot)
        assert not (snapshot / "node_modules" / ".cache").exists()
        assert (snapshot / "node_modules" / ".bin" / "tool").is_file()
        assert (snapshot / "node_modules" / "package").is_symlink()
        assert (snapshot / "node_modules" / "local-package").resolve() == (snapshot / "workspace").resolve()

        lcov = base / "lcov.info"
        lcov.write_text("SF:a.ts\nFNF:10\nFNH:9\nLF:100\nLH:90\nend_of_record\n", encoding="utf-8")
        check_coverage_lcov(lcov)
        for bad in (
            "",
            "SF:a.ts\nFNF:0\nFNH:0\nLF:10\nLH:10\nend_of_record\n",
            "SF:a.ts\nFNF:10\nFNH:9\nLF:100\nLH:89\nend_of_record\n",
            "SF:a.ts\nFNF:10\nFNH:8\nLF:100\nLH:95\nend_of_record\n",
            "SF:a.ts\nFNF:10\nFNH:11\nLF:10\nLH:10\nend_of_record\n",
            "SF:a.ts\nFNF:10\nFNH:10\nLF:10\nLH:11\nend_of_record\n",
        ):
            lcov.write_text(bad, encoding="utf-8")
            try:
                check_coverage_lcov(lcov)
            except RuntimeError:
                pass
            else:
                raise AssertionError(f"Invalid LCOV report was accepted: {bad!r}")
    print("pre-commit helper checks passed", flush=True)


def main():
    if os.environ.get("SURETY_L1_GATE_SELF_TEST") == "1":
        delay = float(os.environ.get("SURETY_L1_GATE_SELF_TEST_SLEEP", "0"))
        if delay > 0:
            time.sleep(delay)
    started = time.monotonic()
    deadline = started + gate_timeout()
    for tool in ("git", "bun", "python3", "gitleaks"):
        if shutil.which(tool) is None:
            raise RuntimeError(f"Missing required tool: {tool}")

    with tempfile.TemporaryDirectory(prefix="surety-l1-") as temporary_name:
        temporary = Path(temporary_name)
        env = environment(temporary)
        root = Path(run(["git", "rev-parse", "--show-toplevel"], Path.cwd(), env, deadline, capture=True).strip())
        snapshot = temporary / "source"
        snapshot.mkdir()
        run(["git", "checkout-index", "--all", "--force", f"--prefix={snapshot}/"], root, env, deadline)
        for relative in DEPENDENCIES:
            link_dependencies(root / relative, snapshot / relative, root, snapshot)

        run([sys.executable, "-B", "scripts/pre-commit.py", "--self-test"], snapshot, env, deadline)
        run(
            [
                "gitleaks",
                "git",
                "--staged",
                "--no-banner",
                "--redact",
                "--config",
                str(snapshot / ".gitleaks.toml"),
            ],
            root,
            env,
            deadline,
        )
        run(["bun", "fmt", "--check", "--no-script"], snapshot, env, deadline)
        run(["bun", "lint", "--no-script", "--max-warnings=0"], snapshot, env, deadline)
        run(["bun", "run", "typecheck"], snapshot, env, deadline)

        coverage = snapshot / "coverage"
        if coverage.exists():
            shutil.rmtree(coverage)
        run(
            [
                "bun",
                "test",
                "--coverage",
                "--coverage-reporter=text",
                "--coverage-reporter=lcov",
                "--coverage-dir=coverage",
            ],
            snapshot,
            env,
            deadline,
        )
        check_coverage_lcov(coverage / "lcov.info")
    print(f"L1 pre-commit passed in {time.monotonic() - started:.2f}s", flush=True)


def interrupt(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGINT, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    try:
        if sys.argv[1:] == ["--self-test"]:
            self_test()
        else:
            main()
    except (
        OSError,
        ValueError,
        KeyError,
        RuntimeError,
        subprocess.SubprocessError,
        TimeoutError,
        SystemExit,
    ) as error:
        print(f"pre-commit failed: {error}", file=sys.stderr)
        sys.exit(1)
