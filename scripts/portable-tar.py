"""Archive a Linux/macOS portable build, including when made on Windows."""

import argparse
from pathlib import Path, PurePosixPath
import tarfile

EXECUTABLE_MAGIC = {
    b"\x7fELF",
    bytes.fromhex("feedface"), bytes.fromhex("cefaedfe"),
    bytes.fromhex("feedfacf"), bytes.fromhex("cffaedfe"),
    bytes.fromhex("cafebabe"), bytes.fromhex("bebafeca"),
    bytes.fromhex("cafebabf"), bytes.fromhex("bfbafeca"),
}


def archive(root, destination):
    if not root.is_dir():
        raise ValueError("The input must be a packaged app directory.")

    def metadata(info):
        info.uid = info.gid = 0
        info.uname = info.gname = ""
        if info.isdir():
            info.mode = 0o755
        elif info.issym() or info.islnk():
            info.mode = 0o777
        elif info.isfile():
            relative = PurePosixPath(info.name).parts[1:]
            with root.joinpath(*relative).open("rb") as source:
                prefix = source.read(4)
            executable = prefix in EXECUTABLE_MAGIC or prefix.startswith(b"#!")
            info.mode = 0o755 if executable else 0o644
        return info

    with tarfile.open(destination, "x:gz", compresslevel=5, dereference=False) as result:
        result.add(root, arcname=root.name, filter=metadata)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("build", type=Path)
    cli.add_argument("archive", type=Path)
    args = cli.parse_args()
    archive(args.build.resolve(), args.archive)
