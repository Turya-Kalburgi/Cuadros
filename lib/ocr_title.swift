import Vision
import AppKit
import Foundation

let args = CommandLine.arguments
guard args.count > 1 else { exit(0) }

var counts: [String: Int] = [:]
for path in args.dropFirst() {
  let url = URL(fileURLWithPath: path)
  guard let img = NSImage(contentsOf: url),
        let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    continue
  }
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  req.usesLanguageCorrection = true
  try? VNImageRequestHandler(cgImage: cg).perform([req])
  var lines: [String] = []
  for obs in req.results ?? [] {
    if let top = obs.topCandidates(1).first {
      let s = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
      if s.count >= 2 { lines.append(s) }
    }
  }
  if !lines.isEmpty {
    let joined = lines.joined(separator: " ")
    counts[joined, default: 0] += 1
  }
}

if let best = counts.max(by: { a, b in
  if a.value != b.value { return a.value < b.value }
  return a.key.count < b.key.count
})?.key {
  print(best)
}
