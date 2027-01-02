#!/usr/bin/env python3
"""Manual Docker-domain regression: candidate ENV defaults reach the recreated container.

Run explicitly on a disposable Docker-capable developer host:

OPENKIT_TEST_APP_UPDATE_ENV_HOST=1 python3 -I -B scripts/docker/app-update-helper.env-host.test.py

Only uniquely named scratch images and stopped fixture containers are created.

This is separate from the deterministic helper suite and does not inspect a deployment.
"""

import importlib.util
import json
import os
import socket
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def load(path, name):
    """Load one checkout-owned module without changing isolated Python's import path."""
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def docker(*args):
    """Require one bounded real Docker observation or fixture effect."""
    result = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=120, check=True)
    return result.stdout


def run_app_creation_env(
    *,
    data_root: Path,
    container_name: str,
    image: str,
    port: int,
    base_env: dict[str, str] | None = None,
) -> dict[str, str]:
    """Isolate run-app.sh from ambient env files and seed-only overrides so fixture cleanup stays exact."""
    env = dict(os.environ if base_env is None else base_env)
    env.pop("OPENKIT_APP_ENV_FILE", None)
    env.pop("OTEL_SDK_DISABLED", None)
    env["OPENKIT_APP_SEED_ONLY"] = "0"
    env["OPENKIT_APP_DATA_ROOT"] = str(data_root)
    env["OPENKIT_APP_CONTAINER"] = container_name
    env["OPENKIT_APP_IMAGE"] = image
    env["OPENKIT_APP_PORT"] = str(port)
    env["BETTER_AUTH_SECRET"] = "test-better-auth-secret-placeholder-1234567890"
    return env


class CandidateEnvironmentHostTests(unittest.TestCase):
    """Docker owns the oracle for merged image and container environment."""

    def test_candidate_default_changes_and_operator_override_survives(self):
        helper = load(ROOT / "scripts/docker/app-update-helper.py", "helper")
        fixtures = load(ROOT / "scripts/docker/app-update-helper.test.py", "fixtures")
        suffix = uuid.uuid4().hex
        old, candidate = "openkit-env-old:" + suffix, "openkit-env-candidate:" + suffix
        name = "openkit-env-" + suffix
        created = []
        images = []
        with tempfile.TemporaryDirectory(prefix="openkit-env-host-") as tmp:
            root = Path(tmp)
            path = fixtures.write_config(root, containerName=name)
            effects = fixtures.RecordingEffects()
            effects.bind(root)
            try:
                for image, default in ((old, "old"), (candidate, "candidate")):
                    (root / "Dockerfile").write_text(
                        'FROM scratch\nENV RELEASE_DEFAULT=' + default + '\nENV OVERRIDE=image\nCMD ["/not-started"]\n'
                    )
                    docker("build", "--quiet", "--tag", image, str(root))
                    images.append(image)
                old_id = docker("create", "--env", "OVERRIDE=operator", old).strip()
                created.append(old_id)
                actual = json.loads(docker("inspect", old_id))[0]
                inspection = effects._container_payload()
                inspection["Image"] = actual["Image"]
                inspection["Config"]["Env"] = actual["Config"]["Env"]
                instance = helper.AppUpdateHelper(helper.load_config(str(path)), helper.CommandEffects(), lambda: 0)
                # Creation uses exactly the helper's replacement options and unchanged helper environment without starting any process.
                with instance._replacement_execution(inspection, candidate, "a" * 40, create_only=True) as argv:
                    candidate_id = docker(*argv[1:]).strip()
                created.append(candidate_id)
                environment = json.loads(docker("inspect", candidate_id))[0]["Config"]["Env"]
                self.assertIn("RELEASE_DEFAULT=candidate", environment)
                self.assertNotIn("RELEASE_DEFAULT=old", environment)
                self.assertIn("OVERRIDE=operator", environment)
            finally:
                for container in reversed(created):
                    docker("rm", container)
                for image in reversed(images):
                    docker("image", "rm", image)

    def test_helper_and_run_app_create_containers_with_bounded_json_file_log_config(self):
        """Real Docker creation-only inspect check for helper replacement/defaults and run-app.sh.

        Uses a scratch image with no executable so run-app.sh proves Docker's parsed HostConfig.LogConfig
        at container creation (not HTTP boot).
        """
        helper = load(ROOT / "scripts/docker/app-update-helper.py", "helper")
        fixtures = load(ROOT / "scripts/docker/app-update-helper.test.py", "fixtures")
        suffix = uuid.uuid4().hex
        image = "openkit-log-limit:" + suffix
        created = []
        images = []
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        with tempfile.TemporaryDirectory(prefix="openkit-log-host-") as tmp:
            root = Path(tmp)
            try:
                (root / "Dockerfile").write_text('FROM scratch\nCMD ["/not-started"]\n', encoding="utf-8")
                docker("build", "--quiet", "--tag", image, str(root))
                images.append(image)
                actual_image_id = json.loads(docker("image", "inspect", image))[0]["Id"]

                for label, log_cfg, expected_size, expected_file in (
                    ("default", {}, "10m", "5"),
                    ("custom", {"max-size": "25m", "max-file": "3"}, "25m", "3"),
                ):
                    sub = root / label
                    sub.mkdir(mode=0o700)
                    cname = f"openkit-log-{label}-{suffix}"
                    cfg_path = fixtures.write_config(sub, containerName=cname)
                    effects = fixtures.RecordingEffects()
                    effects.bind(sub)
                    inspection = effects._container_payload()
                    inspection["Image"] = actual_image_id
                    inspection["Config"]["Env"] = []
                    inspection["HostConfig"]["LogConfig"] = {"Type": "json-file", "Config": dict(log_cfg)}
                    instance = helper.AppUpdateHelper(
                        helper.load_config(str(cfg_path)), helper.CommandEffects(), lambda: 0
                    )
                    with instance._replacement_execution(
                        inspection, image, "a" * 40, create_only=True
                    ) as argv:
                        cid = docker(*argv[1:]).strip()
                    created.append(cid)
                    inspected_log = json.loads(docker("inspect", cid))[0]["HostConfig"]["LogConfig"]
                    self.assertEqual(inspected_log["Type"], "json-file")
                    self.assertEqual(inspected_log["Config"]["max-size"], expected_size)
                    self.assertEqual(inspected_log["Config"]["max-file"], expected_file)

                # Fresh disposable root + unique container/port: run-app.sh creates the real container
                # with its exact docker run flags before scratch exec fails (creation-only log check).
                run_name = f"openkit-log-runapp-{suffix}"
                created.append(run_name)
                env = run_app_creation_env(
                    data_root=root / "fresh-run-app-data",
                    container_name=run_name,
                    image=image,
                    port=port,
                )
                subprocess.run(
                    ["bash", str(ROOT / "scripts/docker/run-app.sh")],
                    cwd=str(ROOT),
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=60,
                    check=False,
                )
                run_log = json.loads(docker("inspect", run_name))[0]["HostConfig"]["LogConfig"]
                self.assertEqual(run_log["Type"], "json-file")
                self.assertEqual(run_log["Config"]["max-size"], "10m")
                self.assertEqual(run_log["Config"]["max-file"], "5")
            finally:
                for container in reversed(created):
                    subprocess.run(["docker", "rm", "-f", container], capture_output=True, check=False)
                for img in reversed(images):
                    subprocess.run(["docker", "image", "rm", img], capture_output=True, check=False)


if __name__ == "__main__":
    if os.environ.get("OPENKIT_TEST_APP_UPDATE_ENV_HOST") != "1":
        raise SystemExit("This manual Docker-domain check requires OPENKIT_TEST_APP_UPDATE_ENV_HOST=1.")
    unittest.main()
