// A caller may forward a T18 permit. A key and Epoch do not grant retirement.
use crate::exec_core::{ReceiptKey, ReceiptRetirePermit, SharedReceiptStore};

fn retire(store: &SharedReceiptStore, permit: ReceiptRetirePermit, key: ReceiptKey, epoch: String) {
    store.enqueue_retire(permit);
    let _ = (&key, &epoch);
    let _ = ReceiptRetirePermit::mint_from_t18(key.clone(), epoch.clone(), String::new()); //~ R2-1-permit E0624 mint_from_t18
    store.enqueue_ack_verified(key, epoch); //~ R2-1-ack E0599 enqueue_ack_verified
}
