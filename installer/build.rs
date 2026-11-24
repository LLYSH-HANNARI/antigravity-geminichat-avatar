use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=../version.json");
    println!("cargo:rerun-if-changed=../src/loader-shim.js");
    println!("cargo:rerun-if-changed=embedded/geminichat-avatar-runtime.zip");

    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR missing"));
    let zip_path = env::var("GEMINICHAT_RUNTIME_ZIP")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            manifest_dir
                .join("embedded")
                .join("geminichat-avatar-runtime.zip")
        });

    if !zip_path.exists() {
        panic!(
            "Missing embedded runtime zip at {}. Please run `node scripts/package-runtime.mjs` first.",
            zip_path.display()
        );
    }

    println!(
        "cargo:rustc-env=GEMINICHAT_RUNTIME_ZIP_PATH={}",
        zip_path.display()
    );
}
