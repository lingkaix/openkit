# Japanese Dictionary

This directory holds `IPADIC-COPYING`, the complete license notice of mecab-ipadic. The upstream mecab-ipadic archive is not committed to the repository: `scripts/retrieval-dictionary.py` owns its pinned URL and SHA-256 digest, verifies an existing local cache offline, refuses any corrupt cached archive without replacing it, and downloads and verifies the archive into the cache (`LINDERA_BUILD_DICTIONARY_CACHE_DIR` or `~/.cache/openkit/lindera`) on a cold cache miss. The unpacked dictionary is a build result and is not committed.
