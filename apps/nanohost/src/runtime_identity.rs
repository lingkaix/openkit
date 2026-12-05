/// Checks the exact protocol grammar of one typed UUIDv7 runtime identity.
pub(crate) fn canonical_v7(value: &str, prefix: &str) -> bool {
    let Some(uuid) = value.strip_prefix(prefix).map(str::as_bytes) else {
        return false;
    };
    uuid.len() == 36
        && uuid[14] == b'7'
        && matches!(uuid[19], b'8' | b'9' | b'a' | b'b')
        && uuid.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                matches!(byte, b'0'..=b'9' | b'a'..=b'f')
            }
        })
}
