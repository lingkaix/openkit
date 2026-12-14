// The fixture has the same cfg(test) and crate privacy as a witness.
fn reopen(store: crate::receipt_store::ReceiptStore) {
    let _checked = crate::receipt_store::SharedReceiptStore::try_new(store);
    let _unchecked = crate::receipt_store::SharedReceiptStore::new; //~ B11-new E0599 new
    let _deliver = |ctx| crate::guarded_mutation::GuardedMutation::guarded(ctx, None::<&std::sync::Mutex<crate::receipt_store::ReceiptStore>>, None, |_| crate::guarded_mutation::ValidateDecision::Proceed(()), |_, _| crate::guarded_mutation::IssueResult::Proved { value: (), settlement: None }); //~ B11-deliver E0599 guarded
}
