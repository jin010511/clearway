"""Generate the demo releases the in-browser precedent model trains on.

These are SYNTHETIC operator records, not real flights. They exist so the demo has a
history to learn from, and the app labels them as synthetic wherever they are used.

The label ("would the dispatcher have signed this as filed?") comes from a plausible
dispatcher utility with noise, not from the policy engine, so the model is not a copy of
the rules and disagreement between the two is meaningful.

    python3 tools/build_history.py      # writes docs/app/data/precedents.json
"""
import json
import math
import os
import random

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "app", "data", "precedents.json")
SEED = 20261212
N = 240


def sigmoid(x):
    return 1 / (1 + math.exp(-x))


def main():
    rnd = random.Random(SEED)
    rows = []
    for _ in range(N):
        row = {
            "crosswindKt": round(rnd.uniform(0, 32), 1),
            "visibilitySm": round(rnd.choice([0.25, 0.5, 0.75, 1, 2, 3, 5, 6, 8, 10]), 2),
            "ceilingKft": round(rnd.uniform(0.2, 8), 1),
            "densityAltitudeKft": round(rnd.uniform(-0.5, 3.2), 2),
            "fuelMargin": round(rnd.uniform(-0.25, 1.6), 2),
            "dutyRemainingH": round(rnd.uniform(0.2, 8), 1),
            "openMel": rnd.choice([0, 0, 0, 1, 1, 2, 3]),
            "night": rnd.choice([0, 0, 0, 1]),
        }
        # Dispatcher utility: this operator pushes in weather, hates tail-end duty,
        # and tolerates one deferred item.
        u = 0.75
        u *= 1.6
        u -= 0.10 * max(0, row["crosswindKt"] - 14)
        u -= 1.1 * max(0, 1.0 - row["visibilitySm"])
        u -= 0.55 * max(0, 1.0 - row["ceilingKft"])
        u -= 0.45 * max(0, row["densityAltitudeKft"] - 1.8)
        u += 0.9 * min(row["fuelMargin"], 0.6)
        u -= 0.35 * max(0, 2.0 - row["dutyRemainingH"])
        u -= 0.45 * max(0, row["openMel"] - 1)
        u -= 0.35 * row["night"]
        p = sigmoid(u)
        row["signed"] = 1 if rnd.random() < p else 0
        rows.append(row)

    payload = {
        "source": {
            "kind": "synthetic",
            "generator": "tools/build_history.py",
            "seed": SEED,
            "rows": N,
            "note": "Demo operator releases generated from a seeded dispatcher utility with noise. Not real flights. The app says so wherever the model is used.",
        },
        "rows": rows,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=1)
    signed = sum(r["signed"] for r in rows)
    print(f"wrote {OUT}: {N} rows, {signed} signed / {N - signed} not signed")


if __name__ == "__main__":
    main()
