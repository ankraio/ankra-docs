"""Check the links between hand-written procedures and their references offline."""
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


def check():
    errors = []
    families = set(re.findall(r"^\| \[ankra ([\w-]+)\]", read("reference/cli/index.mdx"), re.M))
    guides = json.loads(read("scripts/cli-guide-map.json"))
    for name in sorted(families.symmetric_difference(guides)):
        errors.append(f"Reconcile ankra {name} between the CLI index and cli-guide-map.json")
    for name, target in guides.items():
        if not (ROOT / f"{target}.mdx").is_file():
            errors.append(f"No guide for ankra {name} at {target}")

    scopes = dict(re.findall(r"^\| `(\w+)` \| `mcp:(read|write)`", read("platform/mcp-tools.mdx"), re.M))
    # These are procedures where a scope error can surprise a reader.
    procedures = {
        "concepts/pages": {"pages_read": "read"},
        "reference/pages": {"pages_set_headers": "write"},
        "guides/custom-domain-for-a-pages-site": {
            "pages_domains": "read", "pages_add_domain": "write", "pages_check_domain": "write",
            "pages_set_primary_domain": "write", "pages_remove_domain": "write",
        },
        "guides/standby-recovery": {"list_disaster_recovery_pairs": "read"},
        "guides/profile-placement": {"get_stack_profile_placement": "read"},
        "guides/upgrade-decisions": {
            "get_cluster_upgrade_policy": "read", "get_cluster_upgrade_recommendation": "read",
            "preview_cluster_upgrade_plan": "read",
        },
    }
    for path, tools in procedures.items():
        page = read(f"{path}.mdx")
        for tool, scope in tools.items():
            if f"`{tool}`" not in page or scopes.get(tool) != scope:
                errors.append(f"Check {tool} on {path} against mcp:{scope} in the MCP reference")

    steps = json.loads(read("scripts/flow_parity.json"))["steps"]
    preview_note = next((s.get("note", "") for s in steps if s["step"] == "Pull request previews"), "")
    if "Ankra Cloud" in preview_note:
        intro = read("guides/pr-preview-environments.mdx").split("## Prerequisites")[0]
        if "/guides/pr-preview-environments" not in preview_note or not re.search(
            r"<Warning>[^<]*Ankra Cloud", intro, re.S
        ):
            errors.append("Keep the preview matrix caveat linked and visible before setup.")
    for page in (ROOT / "guides").glob("*.mdx"):
        for image in re.findall(r'src="(/images/operations/[^"]+)"', page.read_text(encoding="utf-8")):
            if not (ROOT / image.lstrip("/")).is_file():
                errors.append(f"Missing portal image {image} in {page.name}")
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"Checked {len(families)} CLI families, {sum(map(len, procedures.values()))} MCP tool references, preview guidance and portal images.")
    return 0


if __name__ == "__main__":
    sys.exit(check())
