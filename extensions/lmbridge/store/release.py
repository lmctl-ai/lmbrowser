"""Build store uploads, reviewer source and the portable Linux companion."""
from hashlib import sha256
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZipInfo
import shutil

store = Path(__file__).resolve().parent
extension = store.parent
root = extension.parents[1]
packages = store / "packages"
packages.mkdir(exist_ok=True)

def bundle(filename, files, readme):
    with ZipFile(packages / filename, "w") as archive:
        contents = {str(path.relative_to(root)): path.read_bytes() for path in files}
        contents["README.md"] = readme.encode()
        for name, data in sorted(contents.items()):
            archive.writestr(ZipInfo(name), data)

shared = [root / "package.json", extension / "identity.mjs", extension / "chromium-development-key.txt"]
host = [path for path in (root / "packages/host").iterdir() if path.is_file()]
bundle("lmbridge-linux.zip", shared + host, (store / "QUICKSTART.md").read_text())
fixture = root / "fixtures"
source = shared + host + [fixture / "server.mjs", fixture / "store-demo.html", *sorted((fixture / "court").glob("*.html"))] + [extension / "build.mjs", *sorted((extension / "extension").iterdir())]
bundle("lmbridge-review-source.zip", source, """Build from this directory on Linux with Node.js 24 or newer:
node extensions/lmbridge/build.mjs --chrome-store --edge-store
The unsigned Firefox submission is extensions/lmbridge/dist/lmbridge-firefox.xpi.
No dependency installation or environment variables are needed. PNGs are packaged unchanged.
""")
with TemporaryDirectory() as temp:
    directory = Path(temp)
    with ZipFile(packages / "lmbridge-review-source.zip") as archive:
        archive.extractall(directory)
    run(["node", "extensions/lmbridge/build.mjs", "--chrome-store", "--edge-store"], cwd=directory, check=True)
    for path in (directory / "extensions/lmbridge/dist").iterdir():
        if path.is_file():
            shutil.copyfile(path, packages / path.name)
files = sorted(path for path in packages.iterdir() if path.suffix in {".zip", ".xpi"})
(packages / "SHA256SUMS").write_text("".join(f"{sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in files))
