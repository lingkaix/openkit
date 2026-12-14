// The fixture has the same cfg(test) and crate privacy as a witness.
fn reopen(store: crate::exec_core::ReceiptStore) {
    let _checked = crate::exec_core::SharedReceiptStore::try_new(store);
    let _unchecked = crate::exec_core::SharedReceiptStore::new; //~ B11-new E0599 new
    let _deliver = |ctx| crate::exec_core::GuardedMutation::guarded(ctx, None::<&std::sync::Mutex<crate::exec_core::ReceiptStore>>, None, |_| crate::exec_core::ValidateDecision::Proceed(()), |_, _| crate::exec_core::IssueResult::Proved { value: (), settlement: None }); //~ B11-deliver E0599 guarded
}
