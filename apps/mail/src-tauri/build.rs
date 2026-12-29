fn main() {
  // No Info.plist is put inside the program here. macOS stops a program that
  // reads Contacts with no usage description, and `tauri dev` runs the program
  // outside an app bundle; Tauri itself puts the plist inside that build. The
  // App Store refuses a package whose program has a plist without a bundle
  // identifier (error 90049, 2026-12-29).
  tauri_build::build()
}
