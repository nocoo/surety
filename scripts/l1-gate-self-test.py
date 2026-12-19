#!/usr/bin/env python3
"""Exercise the pre-commit gate against isolated git index mutations."""

from __future__ import annotations

import os
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

DEPENDENCY_DIRS = (
    "node_modules",
    "apps/cli/node_modules",
    "apps/web/node_modules",
    "apps/worker/node_modules",
    "packages/api/node_modules",
    "packages/db/node_modules",
)

HOOK_SNIPPET = (
    "import subprocess\n"
    "source = subprocess.run(['git', 'show', ':scripts/pre-commit.py'], "
    "check=True, stdout=subprocess.PIPE).stdout\n"
    "exec(compile(source, 'scripts/pre-commit.py', 'exec'))\n"
)


@dataclass
class Scenario:
    name: str
    expect_failure: bool
    setup: str


@dataclass
class Result:
    name: str
    expect_failure: bool
    exit_code: int | None
    ok: bool
    detail: str


def run_git(args: list[str], cwd: Path, *, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=cwd,
        check=check,
        text=True,
        capture_output=True,
    )


def link_dependencies(source_repo: Path, worktree: Path) -> None:
    root = source_repo.resolve()
    target_root = worktree.resolve()

    def link_dir(source: Path, target: Path) -> None:
        target.mkdir(parents=True, exist_ok=True)
        for entry in source.iterdir():
            if entry.name.startswith(".") and entry.name not in (".bin", ".bun"):
                continue
            destination = target / entry.name
            if entry.name.startswith("@") and entry.is_dir():
                link_dir(entry, destination)
                continue
            resolved = entry.resolve()
            if resolved.is_relative_to(root) and "node_modules" not in resolved.relative_to(root).parts:
                resolved = target_root / resolved.relative_to(root)
            destination.symlink_to(resolved, target_is_directory=entry.is_dir())

    for relative in DEPENDENCY_DIRS:
        src = source_repo / relative
        dst = worktree / relative
        if not src.is_dir():
            continue
        link_dir(src, dst)


def reset_worktree(worktree: Path) -> None:
    run_git(["reset", "--hard", "HEAD"], worktree)
    run_git(["clean", "-fd"], worktree)


def ensure_git_identity(worktree: Path) -> None:
    if run_git(["config", "user.email"], worktree, check=False).stdout.strip():
        return
    run_git(["config", "user.email", "l1-gate-self-test@localhost"], worktree)
    run_git(["config", "user.name", "L1 Gate Self Test"], worktree)


def stage_file(worktree: Path, relative: str, content: str) -> Path:
    path = worktree / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    if not content.endswith("\n"):
        content += "\n"
    path.write_text(content, encoding="utf-8")
    run_git(["add", relative], worktree)
    return path


def run_hook(worktree: Path, env: dict[str, str] | None = None) -> tuple[int, str]:
    command = [sys.executable, "-B", "-c", HOOK_SNIPPET]
    merged = dict(os.environ)
    merged["PATH"] = os.environ.get("PATH", "")
    if env:
        merged.update(env)
    proc = subprocess.run(
        command,
        cwd=worktree,
        env=merged,
        text=True,
        capture_output=True,
    )
    output = (proc.stdout or "") + (proc.stderr or "")
    return proc.returncode, output


def run_hook_interrupt(worktree: Path) -> tuple[int, str]:
    command = [sys.executable, "-B", "-c", HOOK_SNIPPET]
    proc = subprocess.Popen(
        command,
        cwd=worktree,
        env=os.environ.copy(),
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    time.sleep(0.6)
    try:
        os.killpg(proc.pid, signal.SIGINT)
    except ProcessLookupError:
        pass
    try:
        output, _ = proc.communicate(timeout=120)
    except subprocess.TimeoutExpired:
        proc.kill()
        output, _ = proc.communicate()
        return 1, (output or "") + "\n(killed after interrupt timeout)"
    return proc.returncode, output or ""


def try_commit(worktree: Path, message: str) -> tuple[int, str]:
    ensure_git_identity(worktree)
    commit = subprocess.run(
        ["git", "commit", "--allow-empty", "-m", message],
        cwd=worktree,
        env=os.environ.copy(),
        text=True,
        capture_output=True,
    )
    return commit.returncode, (commit.stdout or "") + (commit.stderr or "")


def setup_ut_fail(wt: Path) -> None:
    stage_file(
        wt,
        "apps/web/src/__tests__/l1-gate-ut-fail.test.ts",
        'import { describe, expect, it } from "bun:test";\n\n'
        'describe("l1 gate ut fail", () => {\n'
        '\tit("fails", () => {\n'
        "\t\texpect(true).toBe(false);\n"
        "\t});\n"
        "});\n",
    )


def setup_coverage_low(wt: Path, metric: str) -> None:
    if metric == "functions":
        body = "\n".join(
            f"export function l1Fn{i}(): number {{\n\treturn {i};\n}}\n" for i in range(30)
        )
        export_ref = "l1Fn0"
    else:
        body = "\n".join(
            f"export function l1LineFn{i}(x: number): number {{\n"
            "\tif (x > 0) {\n"
            f"\t\treturn x + {i};\n"
            "\t}\n"
            f"\treturn x - {i};\n"
            "}\n"
            for i in range(30)
        )
        export_ref = "l1LineFn0"
    stage_file(wt, "apps/web/src/lib/l1-gate-coverage-probe.ts", body)
    stage_file(
        wt,
        "apps/web/src/__tests__/l1-gate-coverage-probe.test.ts",
        'import { expect, test } from "bun:test";\n'
        f'import {{ {export_ref} }} from "../lib/l1-gate-coverage-probe";\n\n'
        'test("imports coverage probe", () => {\n'
        f'\texpect(typeof {export_ref}).toBe("function");\n'
        "});\n",
    )
    subprocess.run(["bun", "fmt", "--no-script", "apps/web/src/__tests__/l1-gate-coverage-probe.test.ts", "apps/web/src/lib/l1-gate-coverage-probe.ts"], cwd=wt, check=True)
    run_git(
        [
            "add",
            "apps/web/src/__tests__/l1-gate-coverage-probe.test.ts",
            "apps/web/src/lib/l1-gate-coverage-probe.ts",
        ],
        wt,
    )


def setup_fmt_error(wt: Path) -> None:
    stage_file(wt, "apps/web/src/lib/l1-gate-fmt-error.ts", "export const x=1\n")


def setup_lint_error(wt: Path) -> None:
    stage_file(wt, "apps/web/src/lib/l1-gate-lint-error.ts", "const broken = ;\n")


def setup_lint_warning(wt: Path) -> None:
    config = (wt / "bunfig.toml").read_text(encoding="utf-8")
    updated = config.replace('[lint.rules]\n', '[lint.rules]\n"no-console" = "warn"\n', 1)
    stage_file(wt, "bunfig.toml", updated)
    stage_file(wt, "apps/web/src/lib/l1-gate-lint-warn.ts", 'console.log("l1 probe");\n')


def setup_type_error(wt: Path) -> None:
    stage_file(
        wt,
        "apps/cli/src/l1-gate-type-error.ts",
        'export const l1TypeError: number = "not-a-number";\n',
    )


def setup_focused_test(wt: Path) -> None:
    stage_file(
        wt,
        "apps/web/src/__tests__/l1-gate-focused.test.ts",
        'import { describe, expect, it } from "bun:test";\n\n'
        'describe("l1 gate focused", () => {\n'
        '\tit.only("focused", () => {\n'
        "\t\texpect(1).toBe(1);\n"
        "\t});\n"
        "});\n",
    )


def setup_skipped_test(wt: Path) -> None:
    stage_file(
        wt,
        "apps/web/src/__tests__/l1-gate-skipped.test.ts",
        'import { describe, expect, it } from "bun:test";\n\n'
        'describe("l1 gate skipped", () => {\n'
        '\tit.skip("skipped", () => {\n'
        "\t\texpect(1).toBe(2);\n"
        "\t});\n"
        '\tit("passes", () => {\n'
        "\t\texpect(1).toBe(1);\n"
        "\t});\n"
        "});\n",
    )


def setup_index_mismatch(wt: Path) -> None:
    bad = 'export const l1IndexProbe: number = "staged-bad";\n'
    stage_file(wt, "apps/web/src/lib/l1-index-probe.ts", bad)
    path = wt / "apps/web/src/lib/l1-index-probe.ts"
    if path.exists():
        path.unlink()


def setup_missing_tool(wt: Path) -> None:
    del wt


def setup_timeout(wt: Path) -> None:
    del wt


SCENARIO_SETUPS = {
    "ut_fail": setup_ut_fail,
    "coverage_functions": lambda wt: setup_coverage_low(wt, "functions"),
    "coverage_lines": lambda wt: setup_coverage_low(wt, "lines"),
    "fmt_error": setup_fmt_error,
    "lint_error": setup_lint_error,
    "lint_warning": setup_lint_warning,
    "type_error": setup_type_error,
    "focused_test": setup_focused_test,
    "skipped_test": setup_skipped_test,
    "index_mismatch": setup_index_mismatch,
    "missing_tool": setup_missing_tool,
    "timeout": setup_timeout,
}

SCENARIOS = [
    Scenario("ut_fail", True, "ut_fail"),
    Scenario("coverage_functions", True, "coverage_functions"),
    Scenario("coverage_lines", True, "coverage_lines"),
    Scenario("fmt_error", True, "fmt_error"),
    Scenario("lint_error", True, "lint_error"),
    Scenario("lint_warning", True, "lint_warning"),
    Scenario("type_error", True, "type_error"),
    Scenario("focused_test", True, "focused_test"),
    Scenario("skipped_test", True, "skipped_test"),
    Scenario("index_mismatch", True, "index_mismatch"),
    Scenario("missing_tool", True, "missing_tool"),
    Scenario("timeout", True, "timeout"),
    Scenario("interrupt", True, "healthy"),
    Scenario("healthy_commit", False, "healthy"),
]


def hook_env_for(name: str) -> dict[str, str]:
    if name == "missing_tool":
        path_parts = []
        gitleaks_path = shutil.which("gitleaks")
        for part in os.environ.get("PATH", "").split(os.pathsep):
            if not part:
                continue
            if gitleaks_path and Path(gitleaks_path).parent.resolve() == Path(part).resolve():
                continue
            path_parts.append(part)
        return {"PATH": os.pathsep.join(path_parts) if path_parts else "/usr/bin:/bin"}
    if name == "timeout":
        return {
            "SURETY_L1_GATE_SELF_TEST": "1",
            "SURETY_L1_TIMEOUT": "0.2",
            "SURETY_L1_GATE_SELF_TEST_SLEEP": "2",
        }
    return {}


def exercise_scenario(worktree: Path, scenario: Scenario) -> Result:
    reset_worktree(worktree)
    if scenario.setup != "healthy":
        setup = SCENARIO_SETUPS[scenario.setup]
        setup(worktree)
    head_before = run_git(["rev-parse", "HEAD"], worktree).stdout.strip()
    env = hook_env_for(scenario.name)

    if scenario.name == "interrupt":
        code, output = run_hook_interrupt(worktree)
    elif scenario.name == "healthy_commit":
        code, output = try_commit(worktree, "l1 gate healthy probe")
    else:
        code, output = run_hook(worktree, env)

    head_after = run_git(["rev-parse", "HEAD"], worktree).stdout.strip()
    failed = code != 0
    ok = failed if scenario.expect_failure else not failed
    if scenario.expect_failure and head_before != head_after and scenario.name != "healthy_commit":
        ok = False
        detail = "HEAD moved on a rejection probe"
    elif not scenario.expect_failure and scenario.name == "healthy_commit" and code != 0:
        ok = False
        detail = "healthy commit blocked"
    elif not scenario.expect_failure and scenario.name == "healthy_commit":
        ok = code == 0
        detail = "git commit --allow-empty succeeded"
    else:
        snippet = output.strip().splitlines()[-1] if output.strip() else "(no output)"
        detail = snippet[:240]

    return Result(scenario.name, scenario.expect_failure, code, ok, detail)


def main() -> int:
    source = Path(run_git(["rev-parse", "--show-toplevel"], Path.cwd()).stdout.strip())
    subprocess.run(
        [sys.executable, "-B", "scripts/pre-commit.py", "--self-test"],
        cwd=source,
        check=True,
    )
    print("pre-commit helper self-test passed", flush=True)
    owned = Path(tempfile.mkdtemp(prefix="surety-l1-gate-suite-"))
    results: list[Result | None] = [None] * len(SCENARIOS)
    work_queue: queue.Queue[tuple[int, Scenario]] = queue.Queue()
    for index, scenario in enumerate(SCENARIOS):
        work_queue.put((index, scenario))
    worktree_lock = threading.Lock()
    worker_count = min(4, len(SCENARIOS))

    def run_worker(worker_id: int) -> None:
        worktree = owned / f"wt-{worker_id}"
        added = False
        try:
            with worktree_lock:
                run_git(["worktree", "add", "--detach", str(worktree), "HEAD"], source)
                added = True
            link_dependencies(source, worktree)
            ensure_git_identity(worktree)
            while True:
                try:
                    index, scenario = work_queue.get_nowait()
                except queue.Empty:
                    break
                results[index] = exercise_scenario(worktree, scenario)
        finally:
            if added:
                with worktree_lock:
                    run_git(["worktree", "remove", "--force", str(worktree)], source, check=False)

    try:
        with ThreadPoolExecutor(max_workers=worker_count) as pool:
            futures = [pool.submit(run_worker, worker_id) for worker_id in range(worker_count)]
            for future in futures:
                future.result()

        print("L1 pre-commit gate self-test", flush=True)
        failures = 0
        for result in results:
            assert result is not None
            status = "PASS" if result.ok else "FAIL"
            if not result.ok:
                failures += 1
            print(
                f"  {status} {result.name}: exit={result.exit_code} "
                f"expect_fail={result.expect_failure} — {result.detail}",
                flush=True,
            )
        if failures:
            print(f"\n{failures} scenario(s) failed", file=sys.stderr)
            return 1
        print(f"\nAll {len(results)} scenarios passed", flush=True)
        return 0
    finally:
        shutil.rmtree(owned, ignore_errors=True)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, subprocess.CalledProcessError, RuntimeError) as error:
        print(f"l1-gate-self-test failed: {error}", file=sys.stderr)
        sys.exit(1)
