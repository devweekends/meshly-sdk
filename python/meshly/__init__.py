"""Meshly sandboxes: throw-away Linux computers for AI agents and scripts.

    from meshly import Sandboxes

    with Sandboxes().create("python") as sb:
        print(sb.run_code("print(1 + 1)").stdout)

Sandboxes and Sandbox are for ordinary code, AsyncSandboxes and AsyncSandbox
for asyncio. Every failure is a SandboxError.
"""

from ._aio import AsyncSandbox, AsyncSandboxes, AsyncSandboxFiles
from ._sandboxes import (
    DEFAULT_URL,
    VERSION,
    ExecResult,
    FileEntry,
    Sandbox,
    SandboxError,
    Sandboxes,
    SandboxFiles,
    Template,
)

__version__ = VERSION

__all__ = [
    "AsyncSandbox",
    "AsyncSandboxFiles",
    "AsyncSandboxes",
    "DEFAULT_URL",
    "ExecResult",
    "FileEntry",
    "Sandbox",
    "SandboxError",
    "SandboxFiles",
    "Sandboxes",
    "Template",
    "__version__",
]
