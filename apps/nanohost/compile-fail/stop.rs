// Checked in the body of the production Stop entry, with its actual receiver.
let _ = (&self.physical_epoch, &self.receipts, &grant);
let _ = &self.route_projection; //~ R2-8-route E0609 route_projection
let _ = &self.mount_namespace; //~ R2-8-mount E0609 mount_namespace
