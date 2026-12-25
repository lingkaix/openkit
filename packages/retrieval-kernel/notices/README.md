# License Notices

Some Rust dependencies of the search program are published without their license text. This directory has the missing texts, so the App image can carry them.

- `UPSTREAM.json` lists each text with its crate, version, source address, revision and digest. The texts are in one directory for each crate. Never change them.
- `ELECTIONS.json` records where OpenKit chose one of several licenses, with the evidence for that crate. The only one is `htmlescape`, for which OpenKit chose Apache-2.0. This is a record of OpenKit, not a text of the author; it names no copyright holder, because the published crate names none.
- `GAPS.json` lists texts that are still missing. It must be empty.

`scripts/retrieval-notices.py` checks each file against its digest and collects them, together with the license that each crate declares, for the image. The [license of the dictionary](../vendor/README.md) comes on top.

When a dependency changes, look for its license text again. Dependencies that only Windows needs are not in the Linux program and need no text here.

## Check an image

The package tests check these files, not an image. `verify-image-notices.py` compares the notices inside two built App images with the files here. In CI, the `candidate-index` job runs it for `app` after indexing both platform digests and before uploading the candidate record. To run it by hand, it needs Docker, Python 3, the pinned Cargo and both images on the machine:

```sh
python3 packages/retrieval-kernel/verify-image-notices.py --amd64-image <image> --arm64-image <image>
```

It never builds, downloads or starts an image. It creates a stopped container for each one, copies the notices out and removes exactly that container. Success means that both images have exactly the expected files. It says nothing about whether the program works.
