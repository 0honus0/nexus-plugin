"""Compile the platform-specific half of a plugin build without frontend dependencies."""
from pathlib import Path
import shutil
import sys

from package_all import build, native_target
from plugin_sources import PREFIX, plugins


def compile_libraries(output):
    target, _ = native_target()
    output.mkdir(parents=True, exist_ok=True)
    for key, package in plugins().items():
        if 'backend' in package['nexus']['entry']:
            name = key.removeprefix(PREFIX)
            shutil.copyfile(build(name, package['version'], target), output / (name + '.so'))


if __name__ == '__main__':
    compile_libraries(Path(sys.argv[1]))
