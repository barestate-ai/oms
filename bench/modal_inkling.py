"""Modal deployment for the Inkling 2 Mini Solana Bench endpoint.

Deploy with:
  INKLING_API_KEY=<random> modal deploy bench/modal_inkling.py
"""

import os
import subprocess

import modal

GGUF = "ggml-org/Inkling-2-Mini-GGUF:IQ4_NL"
SERVED_NAME = "inkling-2-mini"
PORT = 8000
MINUTES = 60
GPU = os.environ.get("INKLING_MODAL_GPU", "L4")

if not os.environ.get("INKLING_API_KEY"):
    raise RuntimeError("INKLING_API_KEY is required; use a random bearer token for the server")

app = modal.App("oms-inkling-2-mini")
secret = modal.Secret.from_dict({"INKLING_API_KEY": os.environ["INKLING_API_KEY"]})
model_cache_vol = modal.Volume.from_name("inkling-gguf-cache", create_if_missing=True)

image = (
    modal.Image.from_registry("ghcr.io/ggml-org/llama.cpp:server-cuda")
    .entrypoint([])
    .run_commands("apt-get update -qq && apt-get install -y -qq python3 && ln -sf /usr/bin/python3 /usr/bin/python")
    .env({"LLAMA_CACHE": "/root/.cache/llama.cpp", "HF_XET_HIGH_PERFORMANCE": "1"})
)


@app.server(
    image=image,
    secrets=[secret],
    gpu=f"{GPU}:1",
    max_containers=1,
    target_concurrency=4,
    scaledown_window=15 * MINUTES,
    startup_timeout=30 * MINUTES,
    volumes={"/root/.cache/llama.cpp": model_cache_vol},
    port=PORT,
    unauthenticated=True,
)
class InklingServer:
    @modal.enter()
    def start(self):
        cmd = [
            "llama-server",
            "-hf",
            GGUF,
            "--alias",
            SERVED_NAME,
            "--host",
            "0.0.0.0",
            "--port",
            str(PORT),
            "--api-key",
            os.environ["INKLING_API_KEY"],
            "--ctx-size",
            os.environ.get("INKLING_MAX_MODEL_LEN", "32768"),
            "--n-gpu-layers",
            "999",
            "--parallel",
            "1",
            "--jinja",
            "--reasoning-format",
            "deepseek",
        ]
        print(*cmd[: cmd.index("--api-key")], "--api-key <redacted>", flush=True)
        self.process = subprocess.Popen(cmd)

    @modal.exit()
    def stop(self):
        self.process.terminate()
