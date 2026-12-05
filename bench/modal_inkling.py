"""Modal deployment for the Inkling 2 Mini Solana Bench endpoint.

Deploy with:
  INKLING_API_KEY=<random> modal deploy bench/modal_inkling.py
"""

import os
import subprocess

import modal

MODEL_NAME = "thinkingmachines/Inkling-2-Mini"
SERVED_NAME = "inkling-2-mini"
VLLM_PORT = 8000
MINUTES = 60
GPU = os.environ.get("INKLING_MODAL_GPU", "L4")

if not os.environ.get("INKLING_API_KEY"):
    raise RuntimeError("INKLING_API_KEY is required; use a random bearer token for the vLLM server")

app = modal.App("oms-inkling-2-mini")
secret = modal.Secret.from_dict({"INKLING_API_KEY": os.environ["INKLING_API_KEY"]})
hf_cache_vol = modal.Volume.from_name("huggingface-cache", create_if_missing=True)
vllm_cache_vol = modal.Volume.from_name("vllm-cache", create_if_missing=True)

image = (
    modal.Image.from_registry("vllm/vllm-openai:inkling-2-mini")
    .entrypoint([])
    .run_commands("ln -sf $(which python3) /usr/bin/python")
    .env(
        {
            "HF_HUB_CACHE": "/root/.cache/huggingface",
            "HF_XET_HIGH_PERFORMANCE": "1",
            "VLLM_LOG_STATS_INTERVAL": "10",
        }
    )
)


@app.server(
    image=image,
    secrets=[secret],
    gpu=f"{GPU}:1",
    max_containers=1,
    target_concurrency=8,
    scaledown_window=15 * MINUTES,
    startup_timeout=20 * MINUTES,
    volumes={
        "/root/.cache/huggingface": hf_cache_vol,
        "/root/.cache/vllm": vllm_cache_vol,
    },
    port=VLLM_PORT,
    unauthenticated=True,
)
class InklingServer:
    @modal.enter()
    def start(self):
        cmd = [
            "vllm",
            "serve",
            MODEL_NAME,
            "--served-model-name",
            SERVED_NAME,
            "--host",
            "0.0.0.0",
            "--port",
            str(VLLM_PORT),
            "--api-key",
            os.environ["INKLING_API_KEY"],
            "--uvicorn-log-level=info",
            "--tensor-parallel-size",
            "1",
            "--max-model-len",
            os.environ.get("INKLING_MAX_MODEL_LEN", "49152"),
            "--max-num-batched-tokens",
            "4096",
            "--max-num-seqs",
            "4",
            "--gpu-memory-utilization",
            "0.97",
            "--kv-cache-dtype",
            "fp8",
            "--enforce-eager",
            "--reasoning-parser",
            "inkling",
            "--enable-auto-tool-choice",
            "--tool-call-parser",
            "inkling",
        ]
        print(*cmd[: cmd.index("--api-key")], "--api-key <redacted>", flush=True)
        self.process = subprocess.Popen(cmd)

    @modal.exit()
    def stop(self):
        self.process.terminate()
