//! Drag of files out of the window, to File Explorer or any other drop target (OLE drag and drop).
//!
//! The Windows shell builds the data object and provides the drop source: the files must exist on this disk.
//! Remote files are downloaded to a temporary folder first (see `drag_folder` in lib.rs).

use windows::Win32::System::Com::{CoTaskMemFree, IDataObject};
use windows::Win32::System::Ole::DROPEFFECT_COPY;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    BHID_DataObject, IShellItem, IShellItemArray, SHCreateItemFromParsingName, SHCreateShellItemArrayFromIDLists, SHDoDragDrop, SHGetIDListFromObject,
};
use windows::core::HSTRING;

/// What Explorer itself would put on the pointer for these files and folders.
fn data_object(paths: &[String]) -> windows::core::Result<IDataObject> {
    let mut lists: Vec<*mut ITEMIDLIST> = Vec::new();
    let built = (|| unsafe {
        for path in paths {
            let item: IShellItem = SHCreateItemFromParsingName(&HSTRING::from(path.as_str()), None)?;
            lists.push(SHGetIDListFromObject(&item)?);
        }
        let borrowed: Vec<*const ITEMIDLIST> = lists.iter().map(|list| list.cast_const()).collect();
        let array: IShellItemArray = SHCreateShellItemArrayFromIDLists(&borrowed)?;
        array.BindToHandler(None, &BHID_DataObject)
    })();
    for list in lists {
        unsafe { CoTaskMemFree(Some(list.cast_const().cast())) };
    }
    built
}

/// Drags `paths` from under the pointer until the button is released; the target copies them.
/// Must run on the main thread. `false`: the button was no longer held, nothing was dragged.
pub fn start(paths: &[String]) -> Result<bool, String> {
    // Without a held button the drag would end at once, as a drop on whatever is under the pointer.
    // Limitation: reads the physical left button; with swapped mouse buttons, nothing is dragged.
    if unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON.0)) } >= 0 {
        return Ok(false);
    }
    let data = data_object(paths).map_err(|error| format!("Cannot drag these files: {error}"))?;
    // A cancelled drag is not an error: the result only says whether a target took the files.
    let _ = unsafe { SHDoDragDrop(None, &data, None, DROPEFFECT_COPY) };
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_files_make_a_data_object_and_missing_ones_do_not() {
        unsafe { windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_APARTMENTTHREADED) }.unwrap();
        let dir = std::env::temp_dir().join(format!("amarre-drag-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("folder")).unwrap();
        std::fs::write(dir.join("a.txt"), "a").unwrap();
        let path = |name: &str| dir.join(name).to_string_lossy().into_owned();

        assert!(data_object(&[path("a.txt"), path("folder")]).is_ok());
        assert!(data_object(&[path("absent.txt")]).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
