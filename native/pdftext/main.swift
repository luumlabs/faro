// faro-pdftext: the text of a PDF she attached in the chat, read with PDFKit. It only reads: the server runs it on a
// copy of the file, inside the Seatbelt box, with no network (server/src/services/attachments.ts). Nothing in the
// PDF is run or opened: no scripts, no links, no embedded files.
//
//   faro-pdftext <file.pdf> [--max-chars N]
//     → {"pages": 12, "read": 12, "text": "…", "cut": false}
//     → {"error": "locked"}       it needs a password
//     → {"error": "unreadable"}   not a PDF, or damaged
//
// A scan has pages and no text: "text" is empty, and the server says so to the model.
import Foundation
import PDFKit

func emit(_ obj: [String: Any]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  exit(obj["error"] == nil ? 0 : 1)
}

let args = CommandLine.arguments
guard args.count > 1, !args[1].hasPrefix("--") else { emit(["error": "usage"]) }
var maxChars = 2_000_000
if let i = args.firstIndex(of: "--max-chars"), i + 1 < args.count, let n = Int(args[i + 1]), n > 0 { maxChars = n }

guard let doc = PDFDocument(url: URL(fileURLWithPath: args[1])) else { emit(["error": "unreadable"]) }
// An empty password opens the PDFs that only restrict printing or copying; a real one is hers to remove.
if doc.isLocked && !doc.unlock(withPassword: "") { emit(["error": "locked"]) }

var text = ""
var read = 0
var cut = false
for i in 0..<doc.pageCount {
  if text.count >= maxChars {
    cut = true
    break
  }
  if let page = doc.page(at: i)?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !page.isEmpty {
    if !text.isEmpty { text += "\n\n" }
    text += page
  }
  read += 1
}
if text.count > maxChars {
  text = String(text.prefix(maxChars))
  cut = true
}
emit(["pages": doc.pageCount, "read": read, "text": text, "cut": cut])
