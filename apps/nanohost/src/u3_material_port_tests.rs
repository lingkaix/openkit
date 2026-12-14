use super::*;

#[test]
fn secret_registry_drop_zeroes_secrets_and_releases_arc_without_leak() {
    let (view, observer) = {
        let unit = SecretBuf::new(vec![1, 2, 3, 4]);
        let view = unit.revocable_view();
        let observer = view.wipe_observer();
        assert!(!observer.is_wiped());
        assert_eq!(Arc::strong_count(&observer.slot), 3);
        (view, observer)
    };
    assert!(observer.is_wiped());
    assert_eq!(
        view.with_unsealed_bytes(|_| ()),
        Err(SecretBufError::Zeroed)
    );
    drop(view);
    assert_eq!(Arc::strong_count(&observer.slot), 1);
}

#[test]
fn secret_registry_revokes_registered_view_synchronously() {
    let scope = MaterialRevocationScope::standalone();
    let unit = SecretBuf::new_scoped(vec![1, 2, 3, 4], scope.clone());
    let view = unit.revocable_view();
    let observer = view.wipe_observer();
    assert!(!observer.is_wiped());
    assert_eq!(view.with_unsealed_bytes(|bytes| bytes.len()), Ok(4));
    scope.revoke_object();
    assert!(observer.is_revoked());
    assert!(view.with_unsealed_bytes(|_| ()).is_err());
    drop(unit);
    assert!(observer.is_wiped());
    assert_eq!(
        view.with_unsealed_bytes(|_| ()),
        Err(SecretBufError::Zeroed)
    );
}
