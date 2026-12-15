// R2-3: Stop has the ingress port but no authority to construct a Create unwind.
if let Some(ingress) = self.docker_ingress.clone() {
    let name = grant.key.object_id.clone();
    let _ = (&handle, &ingress, &name);
    let _ = CreateUnwind::CloseIngress { ingress, name }; //~ R2-3-stop-unwind E0433 CreateUnwind
}
