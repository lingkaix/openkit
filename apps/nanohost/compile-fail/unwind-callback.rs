// R2-3: test both creating the action and submitting it. Rejecting the
// submission alone must not hide an open callback implementation.
let _ = handle.run_blocking("probe", || ()).await;
struct Job<F>(F);
macro_rules! implement_callback {
    ($job:ident, $action:path) => {
        impl<F: FnOnce() + Send + 'static> $action for $job<F> {
            type Output = ();
            fn label(&self) -> &'static str { "probe" }
            fn execute(self) { (self.0)() }
        }
    };
}
implement_callback!(Job, crate::exec_core::CreateUnwindAction); //~ R2-3-implement E0277 Job
let _ = handle.run_create_unwind(Job(|| ())).await; //~ R2-3-submit E0599 run_create_unwind
