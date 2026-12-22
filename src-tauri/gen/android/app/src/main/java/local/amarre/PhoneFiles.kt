package local.amarre

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.Executors

/**
 * The files and folders the user picks in the file picker of Android, for src-tauri/src/phone.rs.
 * No permission is asked: picking gives access to what was picked, and to nothing else.
 *
 * A path is the address Android gave, then the name of what was picked, then the way down inside a folder:
 * content://authority/tree/ID/Folder/sub/file.txt or content://authority/document/ID/file.txt. IDs hold no "/".
 */
@TauriPlugin
class PhoneFiles(private val activity: Activity) : Plugin(activity) {
  private class Doc(val id: String, val dir: Boolean, val size: Long, var modified: Long?)

  /** Providers may be slow (a cloud drive): never on the main thread. One at a time, so `folders` needs no lock. */
  private val work = Executors.newSingleThreadExecutor()

  /** Content of the folders visited since the last pick: Android only finds a child by listing them all. */
  private val folders = HashMap<String, MutableMap<String, Doc>>()

  // Every type is offered: Android knows none for .amarre, and would grey those files out.
  @Command
  fun pickFiles(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType("*/*")
      .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, invoke.getArgs().getBoolean("multiple", false))
    startActivityForResult(invoke, intent, "picked")
  }

  @Command
  fun pickFolder(invoke: Invoke) = startActivityForResult(invoke, Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), "picked")

  /** A new empty file, where the user wants it and under the name they want. */
  @Command
  fun newFile(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType(UNTYPED)
      .putExtra(Intent.EXTRA_TITLE, invoke.getArgs().getString("name"))
    startActivityForResult(invoke, intent, "picked")
  }

  /** Nothing picked: an empty list. */
  @ActivityCallback
  fun picked(invoke: Invoke, result: ActivityResult) = later(invoke) {
    folders.clear()
    val data = if (result.resultCode == Activity.RESULT_OK) result.data else null
    val clip = data?.clipData
    val uris = if (clip != null) (0 until clip.itemCount).map { clip.getItemAt(it).uri } else listOfNotNull(data?.data)
    val items = JSArray()
    for (uri in uris) {
      val document = if (DocumentsContract.isTreeUri(uri)) {
        DocumentsContract.buildDocumentUriUsingTree(uri, DocumentsContract.getTreeDocumentId(uri))
      } else {
        uri
      }
      val name = query(document).keys.firstOrNull() ?: throw Exception("Android gives no name for this file")
      items.put(JSObject().put("path", "$uri/$name").put("name", name))
    }
    JSObject().put("items", items)
  }

  @Command
  fun stat(invoke: Invoke) = later(invoke) {
    val doc = find(invoke.getArgs().getString("path"))
    JSObject().put("entry", doc?.let { describe("", it) })
  }

  @Command
  fun list(invoke: Invoke) = later(invoke) {
    val entries = JSArray()
    for ((name, doc) in children(invoke.getArgs().getString("path"))) entries.put(describe(name, doc))
    JSObject().put("entries", entries)
  }

  @Command
  fun makeDir(invoke: Invoke) = later(invoke) {
    create(invoke.getArgs().getString("path"), Document.MIME_TYPE_DIR)
    JSObject()
  }

  /** Hands over an open file, which the Rust side closes. For writing, the file is created or emptied. */
  @Command
  fun open(invoke: Invoke) = later(invoke) {
    val path = invoke.getArgs().getString("path")
    val write = invoke.getArgs().getBoolean("write", false)
    val doc = find(path) ?: if (write) create(path, UNTYPED) else throw Exception("File not found")
    val file = activity.contentResolver.openFileDescriptor(address(path, doc), if (write) "wt" else "r")
      ?: throw Exception("Android did not open this file")
    if (write) doc.modified = System.currentTimeMillis() / 1000
    JSObject().put("fd", file.detachFd())
  }

  private fun later(invoke: Invoke, answer: () -> JSObject) = work.execute {
    try {
      invoke.resolve(answer())
    } catch (error: Exception) {
      invoke.reject(error.message ?: error.toString())
    }
  }

  private fun describe(name: String, doc: Doc): JSObject =
    JSObject().put("name", name).put("dir", doc.dir).put("size", doc.size).put("modified", doc.modified)

  /** What the user picked, and whether `path` is that very thing or something inside. */
  private fun root(path: String): Pair<Uri, Boolean> {
    val match = ROOT.matchEntire(path) ?: throw Exception("Not a file picked on this phone")
    return Pair(Uri.parse(match.groupValues[1]), match.groupValues[2].isEmpty())
  }

  private fun address(path: String, doc: Doc): Uri {
    val (picked) = root(path)
    return if (DocumentsContract.isTreeUri(picked)) DocumentsContract.buildDocumentUriUsingTree(picked, doc.id) else picked
  }

  private fun find(path: String): Doc? {
    val (picked, itself) = root(path)
    if (!itself) return children(path.substringBeforeLast('/'))[path.substringAfterLast('/')]
    if (!DocumentsContract.isTreeUri(picked)) return query(picked).values.firstOrNull()
    return Doc(DocumentsContract.getTreeDocumentId(picked), true, 0, null)
  }

  private fun children(path: String): MutableMap<String, Doc> = folders.getOrPut(path) {
    val folder = find(path) ?: throw Exception("Folder not found")
    query(DocumentsContract.buildChildDocumentsUriUsingTree(root(path).first, folder.id))
  }

  private fun create(path: String, type: String): Doc {
    val siblings = children(path.substringBeforeLast('/'))
    val name = path.substringAfterLast('/')
    val parent = find(path.substringBeforeLast('/')) ?: throw Exception("Folder not found")
    val made = DocumentsContract.createDocument(activity.contentResolver, address(path, parent), type, name)
      ?: throw Exception("Android did not create $name")
    val doc = Doc(DocumentsContract.getDocumentId(made), type == Document.MIME_TYPE_DIR, 0, null)
    siblings[name] = doc
    return doc
  }

  /** The documents at `uri`, one or the content of a folder, by name. */
  private fun query(uri: Uri): MutableMap<String, Doc> {
    val columns = arrayOf(
      Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED
    )
    val found = LinkedHashMap<String, Doc>()
    val cursor = activity.contentResolver.query(uri, columns, null, null, null) ?: throw Exception("Android does not answer for this file")
    cursor.use {
      while (it.moveToNext()) {
        // The name comes from another app: it must stay one step of a path.
        val name = (it.getString(1) ?: continue).replace('/', '_')
        val modified = if (it.isNull(4)) null else it.getLong(4) / 1000
        found[name] = Doc(it.getString(0), it.getString(2) == Document.MIME_TYPE_DIR, if (it.isNull(3)) 0 else it.getLong(3), modified)
      }
    }
    return found
  }

  private companion object {
    /** A type Android knows would have it change the extension of a new file: this one leaves the name alone. */
    const val UNTYPED = "application/octet-stream"
    val ROOT = Regex("(content://[^/]+/(?:tree|document)/[^/]+)/[^/]+(?:/(.+))?", RegexOption.DOT_MATCHES_ALL)
  }
}
