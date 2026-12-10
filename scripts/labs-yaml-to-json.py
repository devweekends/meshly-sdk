#!/usr/bin/env python3
"""Converts Edorax's shell labs to the JSON the Labs SDK's verifier reads.

Edorax-core keeps one YAML file per lab in labs/shell, and index.yaml lists the
slugs in the order the app offers them. This writes OUT/<slug>.json for every
lab file and OUT/index.json, the listed slugs in that order, which
sdk/labs-js/examples/verify-labs.mjs follows when given the folder.

Usage: python3 -I scripts/labs-yaml-to-json.py EDORAX_CORE/labs/shell OUT
Needs PyYAML, as Edorax's own lab scripts do (sudo apt install python3-yaml).

The lab files are Edorax's content: keep OUT out of this repository.
"""
import json
import os
import sys

try:
    import yaml
except ImportError:
    sys.exit("labs-yaml-to-json: needs PyYAML (sudo apt install python3-yaml, or pip install pyyaml)")


class Loader(yaml.SafeLoader):
    """A safe loader that keeps dates as the text they are written as."""


Loader.yaml_implicit_resolvers = {
    first: [(tag, regexp) for tag, regexp in resolvers if tag != "tag:yaml.org,2002:timestamp"]
    for first, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
}


def fix(value):
    """YAML 1.1 reads a bare key `on` (a check's or a mistake's machine) as true."""
    if isinstance(value, dict):
        return {("on" if key is True else key): fix(item) for key, item in value.items()}
    if isinstance(value, list):
        return [fix(item) for item in value]
    return value


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__.strip().split("\n\n")[2])
    src, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(src, "index.yaml"), encoding="utf-8") as f:
        index = yaml.load(f, Loader=Loader) or {}
    listed = index.get("labs", []) if isinstance(index, dict) else list(index)
    converted = []
    for name in sorted(os.listdir(src)):
        if not name.endswith(".yaml") or name == "index.yaml":
            continue
        with open(os.path.join(src, name), encoding="utf-8") as f:
            lab = fix(yaml.load(f, Loader=Loader))
        slug = lab.get("slug") or name[: -len(".yaml")]
        with open(os.path.join(out, slug + ".json"), "w", encoding="utf-8") as f:
            json.dump(lab, f, indent=2, ensure_ascii=False)
            f.write("\n")
        converted.append(slug)
    missing = [slug for slug in listed if slug not in converted]
    with open(os.path.join(out, "index.json"), "w", encoding="utf-8") as f:
        json.dump([slug for slug in listed if slug in converted], f, indent=2)
        f.write("\n")
    print(f"converted {len(converted)} labs into {out}; index.yaml lists {len(listed)}" + (f", {len(missing)} without a file: {' '.join(missing)}" if missing else ""))


if __name__ == "__main__":
    main()
