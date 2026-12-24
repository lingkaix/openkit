# Japanese Dictionary

This directory has the unchanged archive of mecab-ipadic, which the build puts into the search program, and `IPADIC-COPYING`, its complete license. `scripts/retrieval-dictionary.py` knows the digest of the archive and checks it before every build, so no build has to download it. The unpacked dictionary is a build result and is not committed.
