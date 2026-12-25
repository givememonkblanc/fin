use std::{env, fs, path::PathBuf};
fn main() {
    println!("cargo:rerun-if-env-changed=FIN_WEB_DIST");
    let root = PathBuf::from(env::var_os("FIN_WEB_DIST").unwrap_or_else(|| "dist/web".into()));
    println!("cargo:rerun-if-changed={}", root.display());
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let mut code =
        "fn asset(path:&str)->Option<(&'static str,&'static [u8])>{match path {\n".to_owned();
    for (file, mime) in [
        ("index.html", "text/html; charset=utf-8"),
        ("assets/fin.js", "application/javascript"),
        ("assets/fin.css", "text/css"),
        ("manifest.json", "application/json"),
        ("sw.js", "application/javascript"),
        ("fin-favicon.svg", "image/svg+xml"),
    ] {
        let p = root.join(file);
        if p.is_file() {
            code.push_str(&format!(
                "{file:?}=>Some(({mime:?}, include_bytes!({:?}))),\n",
                p.canonicalize().unwrap()
            ));
        } else {
            println!("cargo:warning=Missing {file}. Build the web bundle before packaging Fin.");
        }
    }
    code.push_str("_=>None,}}");
    fs::write(out.join("assets.rs"), code).unwrap();
}
