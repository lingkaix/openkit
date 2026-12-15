// The worker can check session end but cannot keep a raw H2 sender.
let _: bool = self.sender.is_closed();
let _check = async {
    let _: h2::client::SendRequest<bytes::Bytes> = self.sender.ready_for_request().await.unwrap(); //~ R2-4-image-sender E0599 ready_for_request
};
