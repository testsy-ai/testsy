// Pair a photo and a clip as a Live Photo: both carry the same content identifier (the photo in Apple's maker notes,
// key 17; the clip as com.apple.quicktime.content.identifier) and the clip gets a still-image-time track, which is what
// Photos (and simctl addmedia) look for. usage: swift make-live-photo.swift in.jpg in.mov out.jpg out.mov
import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

let a = CommandLine.arguments
guard a.count == 5 else { print("usage: make-live-photo in.jpg in.mov out.jpg out.mov"); exit(2) }
let id = UUID().uuidString
let (inJpg, inMov, outJpg, outMov) = (URL(fileURLWithPath: a[1]), URL(fileURLWithPath: a[2]), URL(fileURLWithPath: a[3]), URL(fileURLWithPath: a[4]))
try? FileManager.default.removeItem(at: outJpg); try? FileManager.default.removeItem(at: outMov)

// Photo: copy with the identifier in the Apple maker-note dictionary.
guard let src = CGImageSourceCreateWithURL(inJpg as CFURL, nil), let dst = CGImageDestinationCreateWithURL(outJpg as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { print("cannot read \(inJpg.path)"); exit(1) }
var props = (CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [String: Any]) ?? [:]
props[kCGImagePropertyMakerAppleDictionary as String] = ["17": id]
CGImageDestinationAddImageFromSource(dst, src, 0, props as CFDictionary)
guard CGImageDestinationFinalize(dst) else { print("cannot write \(outJpg.path)"); exit(1) }

// Clip: re-encode with the identifier as file metadata and a timed still-image-time item at the start.
let asset = AVURLAsset(url: inMov)
let sem = DispatchSemaphore(value: 0)
Task {
  do {
    guard let track = try await asset.loadTracks(withMediaType: .video).first else { print("no video track"); exit(1) }
    let size = try await track.load(.naturalSize), duration = try await asset.load(.duration)
    let reader = try AVAssetReader(asset: asset)
    let out = AVAssetReaderTrackOutput(track: track, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]); reader.add(out)
    let writer = try AVAssetWriter(outputURL: outMov, fileType: .mov)
    let idItem = AVMutableMetadataItem(); idItem.key = "com.apple.quicktime.content.identifier" as NSString; idItem.keySpace = .quickTimeMetadata; idItem.value = id as NSString; idItem.dataType = "com.apple.metadata.datatype.UTF-8"
    writer.metadata = [idItem]
    let vin = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: size.width, AVVideoHeightKey: size.height, AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 1_200_000]]); vin.expectsMediaDataInRealTime = false; writer.add(vin)
    let spec: [NSString: Any] = [kCMMetadataFormatDescriptionMetadataSpecificationKey_Identifier: "mdta/com.apple.quicktime.still-image-time", kCMMetadataFormatDescriptionMetadataSpecificationKey_DataType: "com.apple.metadata.datatype.int8"]
    var desc: CMFormatDescription?; CMMetadataFormatDescriptionCreateWithMetadataSpecifications(allocator: kCFAllocatorDefault, metadataType: kCMMetadataFormatType_Boxed, metadataSpecifications: [spec] as CFArray, formatDescriptionOut: &desc)
    let min = AVAssetWriterInput(mediaType: .metadata, outputSettings: nil, sourceFormatHint: desc); writer.add(min)
    let adaptor = AVAssetWriterInputMetadataAdaptor(assetWriterInput: min)
    writer.startWriting(); reader.startReading(); writer.startSession(atSourceTime: .zero)
    let still = AVMutableMetadataItem(); still.key = "com.apple.quicktime.still-image-time" as NSString; still.keySpace = .quickTimeMetadata; still.value = 0 as NSNumber; still.dataType = "com.apple.metadata.datatype.int8"
    adaptor.append(AVTimedMetadataGroup(items: [still], timeRange: CMTimeRange(start: CMTime(value: duration.value / 2, timescale: duration.timescale), duration: CMTime(value: 1, timescale: 100))))
    min.markAsFinished()
    while let buf = out.copyNextSampleBuffer() { while !vin.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 5_000_000) }; vin.append(buf) }
    vin.markAsFinished(); await writer.finishWriting()
    if writer.status != .completed { print("write failed: \(String(describing: writer.error))"); exit(1) }
    print("live photo pair \(id): \(outJpg.lastPathComponent) + \(outMov.lastPathComponent)")
  } catch { print("error: \(error)"); exit(1) }
  sem.signal()
}
sem.wait()
