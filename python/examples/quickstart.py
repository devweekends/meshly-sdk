"""Start a Python sandbox, give it a file, run code on it, and end it.

    export MESHLY_SANDBOX_KEY=sbk_...   # from the dashboard's Sandboxes page
    python examples/quickstart.py

On a community machine a sandbox costs credits for each minute it lives: the
dashboard's Credits page shows how many you have.
"""

from meshly import Sandboxes, SandboxError

api = Sandboxes()

try:
    with api.create("python", timeout_seconds=600) as sb:
        print("started", sb.id)
        sb.files.write("scores.csv", "name,score\nada,9\nlin,7\nsam,8\n")
        r = sb.run_code(
            "import pandas as pd\n"
            "df = pd.read_csv('scores.csv')\n"
            "print(df.score.mean())\n"
        )
        print("mean score:", r.stdout.strip())
        print(sb.exec("ls -la /work").stdout)
    print("ended")
except SandboxError as e:
    if e.code == "no_credits":
        print(f"{e.message}. Add credits at {e.add_credits_url}")
    else:
        raise
