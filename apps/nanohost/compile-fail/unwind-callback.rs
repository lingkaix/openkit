// R2-3: in the actual Image and Stop entries, an ordinary callback is legal.
// The submit method itself must be absent, not just reject this payload.
struct Job<F>(F);
let job = Job(|| ());
let _ = handle.run_blocking("probe", job.0).await;
let _ = handle.run_create_unwind(Job(|| ())).await; //~ R2-3-submit E0599 run_create_unwind
