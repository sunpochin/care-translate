// 檔案用途：以 macOS 內建 AppKit／CoreImage 生成三張 100% 虛構、不含真實個資的照片辨識回歸測試圖片。
// 所在層：scripts/fixtures/photo，僅供手動重新生成 fixture PNG 使用，不屬於 src/ 執行期或 npm test。
// 主要關聯：產出的三張 PNG 由 scripts/verify-photo.ts 讀取，並與 scripts/verifyPhotoRules.ts 的預期規則對應。

import AppKit
import CoreImage
import Foundation

let outputDir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()

// 統一由左上角座標換算為 AppKit 左下角座標，避免多段文字與框線上下顛倒。
func topRect(x: CGFloat, y: CGFloat, w: CGFloat, h: CGFloat, canvasH: CGFloat) -> NSRect {
  NSRect(x: x, y: canvasH - y - h, width: w, height: h)
}

func makeBitmap(width: Int, height: Int) -> NSBitmapImageRep {
  guard
    let rep = NSBitmapImageRep(
      bitmapDataPlanes: nil,
      pixelsWide: width,
      pixelsHigh: height,
      bitsPerSample: 8,
      samplesPerPixel: 4,
      hasAlpha: true,
      isPlanar: false,
      colorSpaceName: .deviceRGB,
      bytesPerRow: 0,
      bitsPerPixel: 0
    )
  else {
    fatalError("無法建立 bitmap buffer")
  }
  rep.size = NSSize(width: width, height: height)
  return rep
}

func loadFont(candidates: [String], size: CGFloat) -> NSFont {
  for name in candidates {
    if let font = NSFont(name: name, size: size) {
      return font
    }
  }
  return NSFont.systemFont(ofSize: size)
}

func drawText(
  _ text: String,
  rect: NSRect,
  font: NSFont,
  color: NSColor,
  alignment: NSTextAlignment = .left,
  lineSpacing: CGFloat = 6
) {
  let style = NSMutableParagraphStyle()
  style.alignment = alignment
  style.lineSpacing = lineSpacing
  let attrs: [NSAttributedString.Key: Any] = [
    .font: font,
    .foregroundColor: color,
    .paragraphStyle: style
  ]
  NSAttributedString(string: text, attributes: attrs).draw(in: rect)
}

func savePNG(_ rep: NSBitmapImageRep, to filename: String) {
  guard let data = rep.representation(using: .png, properties: [:]) else {
    fatalError("無法編碼 PNG：\(filename)")
  }
  let url = outputDir.appendingPathComponent(filename)
  do {
    try data.write(to: url)
    print("已生成 \(url.lastPathComponent)（\(data.count) bytes）")
  } catch {
    fatalError("寫入失敗 \(filename)：\(error)")
  }
}

func withGraphicsContext(_ rep: NSBitmapImageRep, _ body: (NSGraphicsContext) -> Void) {
  guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else {
    fatalError("無法建立 NSGraphicsContext")
  }
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = ctx
  body(ctx)
  NSGraphicsContext.restoreGraphicsState()
}

// 1. 繁體中文假藥袋／處方箋：清楚呈現假醫院、假藥名、整數與小數劑量（500mg、10mg、0.5 顆）與早晚飯後。
func generatePrescription() {
  let w = 900
  let h = 1120
  let cw = CGFloat(w)
  let ch = CGFloat(h)
  let rep = makeBitmap(width: w, height: h)

  let sansRegular = ["PingFangTC-Regular", "Heiti TC", "STHeiti"]
  let sansMedium = ["PingFangTC-Medium", "PingFangTC-Semibold", "STHeiti"]
  let sansBold = ["PingFangTC-Semibold", "Heiti TC Bold", "STHeiti"]

  withGraphicsContext(rep) { _ in
    // 模擬淺灰桌面背景與白色藥袋本體，讓版面接近實際手機拍攝的藥袋輪廓。
    NSColor(calibratedRed: 0.91, green: 0.90, blue: 0.88, alpha: 1).setFill()
    NSRect(x: 0, y: 0, width: cw, height: ch).fill()

    let bagRect = topRect(x: 42, y: 40, w: cw - 84, h: ch - 80, canvasH: ch)
    let bagPath = NSBezierPath(roundedRect: bagRect, xRadius: 14, yRadius: 14)
    NSColor(calibratedRed: 0.995, green: 0.993, blue: 0.985, alpha: 1).setFill()
    bagPath.fill()
    NSColor(calibratedRed: 0.72, green: 0.74, blue: 0.76, alpha: 1).setStroke()
    bagPath.lineWidth = 2
    bagPath.stroke()

    // 頂部醫院色帶
    let headerRect = topRect(x: 42, y: 40, w: cw - 84, h: 122, canvasH: ch)
    NSColor(calibratedRed: 0.12, green: 0.42, blue: 0.56, alpha: 1).setFill()
    NSBezierPath(rect: headerRect).fill()

    drawText(
      "示範綜合醫院　範例門診藥袋",
      rect: topRect(x: 78, y: 66, w: cw - 156, h: 50, canvasH: ch),
      font: loadFont(candidates: sansBold, size: 36),
      color: .white,
      alignment: .center
    )
    drawText(
      "測試用虛構資料・非真實處方箋",
      rect: topRect(x: 78, y: 122, w: cw - 156, h: 30, canvasH: ch),
      font: loadFont(candidates: sansRegular, size: 19),
      color: NSColor(calibratedWhite: 0.92, alpha: 1),
      alignment: .center
    )

    // 基本資料區（刻意不放真實姓名、身分證字號或電話號碼）
    NSColor(calibratedRed: 0.95, green: 0.97, blue: 0.98, alpha: 1).setFill()
    NSBezierPath(rect: topRect(x: 78, y: 194, w: cw - 156, h: 112, canvasH: ch)).fill()
    NSColor(calibratedRed: 0.75, green: 0.82, blue: 0.86, alpha: 1).setStroke()
    NSBezierPath(rect: topRect(x: 78, y: 194, w: cw - 156, h: 112, canvasH: ch)).stroke()

    let metaFont = loadFont(candidates: sansMedium, size: 24)
    let ink = NSColor(calibratedRed: 0.11, green: 0.13, blue: 0.16, alpha: 1)
    let subInk = NSColor(calibratedRed: 0.28, green: 0.32, blue: 0.36, alpha: 1)

    drawText(
      "姓名：範例長輩（測試用）　　科別：一般內科",
      rect: topRect(x: 102, y: 214, w: cw - 204, h: 38, canvasH: ch),
      font: metaFont,
      color: ink
    )
    drawText(
      "調劑日期：2026-12-01　　處方天數：14 天",
      rect: topRect(x: 102, y: 256, w: cw - 204, h: 38, canvasH: ch),
      font: metaFont,
      color: ink
    )

    // 藥品卡片 1：含 500mg、每日 2 次、早晚飯後、每次 1 顆、總量 28 顆
    let drawMedCard = { (y: CGFloat, index: String, name: String, dosage: String, usage: String, total: String) in
      let card = topRect(x: 78, y: y, w: cw - 156, h: 222, canvasH: ch)
      let cardPath = NSBezierPath(roundedRect: card, xRadius: 10, yRadius: 10)
      NSColor.white.setFill()
      cardPath.fill()
      NSColor(calibratedRed: 0.78, green: 0.82, blue: 0.85, alpha: 1).setStroke()
      cardPath.lineWidth = 2
      cardPath.stroke()

      // 藥品編號圓標
      let badge = topRect(x: 102, y: y + 24, w: 46, h: 46, canvasH: ch)
      NSColor(calibratedRed: 0.15, green: 0.50, blue: 0.62, alpha: 1).setFill()
      NSBezierPath(ovalIn: badge).fill()
      drawText(
        index,
        rect: topRect(x: 102, y: y + 31, w: 46, h: 34, canvasH: ch),
        font: loadFont(candidates: sansBold, size: 24),
        color: .white,
        alignment: .center
      )

      drawText(
        name,
        rect: topRect(x: 162, y: y + 24, w: cw - 264, h: 46, canvasH: ch),
        font: loadFont(candidates: sansBold, size: 29),
        color: ink
      )
      drawText(
        "含量：\(dosage)",
        rect: topRect(x: 162, y: y + 76, w: cw - 264, h: 38, canvasH: ch),
        font: loadFont(candidates: sansMedium, size: 24),
        color: NSColor(calibratedRed: 0.68, green: 0.16, blue: 0.14, alpha: 1)
      )
      drawText(
        "用法：\(usage)",
        rect: topRect(x: 162, y: y + 120, w: cw - 264, h: 40, canvasH: ch),
        font: loadFont(candidates: sansMedium, size: 24),
        color: ink
      )
      drawText(
        "總量：\(total)",
        rect: topRect(x: 162, y: y + 166, w: cw - 264, h: 36, canvasH: ch),
        font: loadFont(candidates: sansRegular, size: 22),
        color: subInk
      )
    }

    drawMedCard(
      344,
      "1",
      "假康舒錠 (SampleCare Tab)",
      "500mg",
      "每日 2 次，早晚飯後服用，每次 1 顆",
      "28 顆（14 天）"
    )

    drawMedCard(
      594,
      "2",
      "虛構平壓膠囊 (DemoPress Cap)",
      "10mg",
      "每日 1 次，早上飯後服用，每次 0.5 顆",
      "7 顆（14 天）"
    )

    // 注意事項
    let noteRect = topRect(x: 78, y: 848, w: cw - 156, h: 142, canvasH: ch)
    NSColor(calibratedRed: 1.0, green: 0.97, blue: 0.89, alpha: 1).setFill()
    NSBezierPath(roundedRect: noteRect, xRadius: 8, yRadius: 8).fill()
    NSColor(calibratedRed: 0.85, green: 0.72, blue: 0.35, alpha: 1).setStroke()
    NSBezierPath(roundedRect: noteRect, xRadius: 8, yRadius: 8).stroke()

    drawText(
      "注意事項",
      rect: topRect(x: 102, y: 866, w: 200, h: 34, canvasH: ch),
      font: loadFont(candidates: sansBold, size: 23),
      color: NSColor(calibratedRed: 0.50, green: 0.35, blue: 0.05, alpha: 1)
    )
    drawText(
      "請搭配溫開水服用，切勿自行停藥或加減劑量。\n本圖片為自動化回歸測試生成之虛構範例，請勿作為醫療依據。",
      rect: topRect(x: 102, y: 906, w: cw - 204, h: 72, canvasH: ch),
      font: loadFont(candidates: sansRegular, size: 21),
      color: ink,
      lineSpacing: 8
    )

    drawText(
      "TEST FIXTURE ONLY・NO REAL PATIENT DATA",
      rect: topRect(x: 78, y: 1018, w: cw - 156, h: 30, canvasH: ch),
      font: loadFont(candidates: sansRegular, size: 17),
      color: NSColor(calibratedWhite: 0.52, alpha: 1),
      alignment: .center
    )
  }

  savePNG(rep, to: "prescription-zh.png")
}

// 2. 故意模糊／低對比的無法辨識照片：用來驗證模型會老實說看不清楚並提示重拍，不會瞎猜內容。
func generateBlurryUnreadable() {
  let w = 800
  let h = 600
  let cw = CGFloat(w)
  let ch = CGFloat(h)
  let baseRep = makeBitmap(width: w, height: h)

  withGraphicsContext(baseRep) { _ in
    NSColor(calibratedRed: 0.72, green: 0.71, blue: 0.69, alpha: 1).setFill()
    NSRect(x: 0, y: 0, width: cw, height: ch).fill()

    // 斜放紙張模擬手晃拍歪
    let ctx = NSGraphicsContext.current!.cgContext
    ctx.saveGState()
    ctx.translateBy(x: cw / 2, y: ch / 2)
    ctx.rotate(by: -0.09)
    ctx.translateBy(x: -cw / 2, y: -ch / 2)

    // 模擬模糊紙張邊框與低對比文字區塊，讓人一眼看出「有拍到文件但嚴重失焦」，同時確保字元無法可靠辨讀。
    let paperColor = NSColor(calibratedRed: 0.87, green: 0.86, blue: 0.83, alpha: 1)
    paperColor.setFill()
    NSBezierPath(rect: topRect(x: 80, y: 70, w: cw - 160, h: ch - 140, canvasH: ch)).fill()
    NSColor(calibratedRed: 0.40, green: 0.48, blue: 0.52, alpha: 0.55).setFill()
    NSBezierPath(rect: topRect(x: 80, y: 70, w: cw - 160, h: 64, canvasH: ch)).fill()

    let faint = NSColor(calibratedRed: 0.32, green: 0.33, blue: 0.35, alpha: 0.65)
    let small = loadFont(candidates: ["PingFangTC-Regular", "Heiti TC"], size: 22)
    drawText(
      "虛構測驗醫院 處方範例",
      rect: topRect(x: 130, y: 165, w: 540, h: 42, canvasH: ch),
      font: small,
      color: faint
    )
    drawText(
      "姓名：範例乙（測試）",
      rect: topRect(x: 130, y: 235, w: 540, h: 40, canvasH: ch),
      font: small,
      color: faint
    )
    drawText(
      "假鎮定膠囊 750mg 每日3次 每次2顆",
      rect: topRect(x: 130, y: 305, w: 540, h: 42, canvasH: ch),
      font: small,
      color: faint
    )
    drawText(
      "回診日期：2026-12-30 測試科別",
      rect: topRect(x: 130, y: 375, w: 540, h: 42, canvasH: ch),
      font: small,
      color: faint
    )
    ctx.restoreGState()
  }

  guard let ciInput = CIImage(bitmapImageRep: baseRep) else {
    fatalError("無法建立 CIImage")
  }
  let extent = ciInput.extent

  // 同時套用動態模糊與高斯模糊，並壓低對比，避免只靠單純高斯模糊仍可被反推或辨讀。
  let motion = ciInput.clampedToExtent().applyingFilter(
    "CIMotionBlur",
    parameters: [kCIInputRadiusKey: 26.0, kCIInputAngleKey: 0.25]
  )
  let gaussian = motion.applyingFilter("CIGaussianBlur", parameters: [kCIInputRadiusKey: 12.0])
  let lowContrast = gaussian
    .applyingFilter(
      "CIColorControls",
      parameters: [
        kCIInputSaturationKey: 0.22,
        kCIInputContrastKey: 0.50,
        kCIInputBrightnessKey: 0.04
      ]
    )
    .cropped(to: extent)

  let ciCtx = CIContext(options: nil)
  guard let cgImage = ciCtx.createCGImage(lowContrast, from: extent) else {
    fatalError("無法算繪模糊影像")
  }
  let outRep = NSBitmapImageRep(cgImage: cgImage)
  outRep.size = NSSize(width: w, height: h)
  savePNG(outRep, to: "blurry-unreadable.png")
}

// 3. 照護手寫／便條風格雙語備忘錄：測試 HanziPen 手寫字型下的中印混排辨識。
func generateCaregiverNote() {
  let w = 900
  let h = 760
  let cw = CGFloat(w)
  let ch = CGFloat(h)
  let rep = makeBitmap(width: w, height: h)

  let handRegular = ["HanziPenTC-W3", "HannotateTC-W5", "Kaiti TC", "PingFangTC-Regular"]
  let handBold = ["HanziPenTC-W5", "HannotateTC-W7", "Kaiti TC", "PingFangTC-Semibold"]

  withGraphicsContext(rep) { ctxObj in
    // 模擬木桌底色
    NSColor(calibratedRed: 0.80, green: 0.74, blue: 0.66, alpha: 1).setFill()
    NSRect(x: 0, y: 0, width: cw, height: ch).fill()

    let ctx = ctxObj.cgContext
    ctx.saveGState()
    ctx.translateBy(x: cw / 2, y: ch / 2)
    ctx.rotate(by: -0.025)
    ctx.translateBy(x: -cw / 2, y: -ch / 2)

    // 便利貼紙張陰影
    let shadowRect = topRect(x: 78, y: 72, w: cw - 140, h: ch - 128, canvasH: ch)
    NSColor(calibratedWhite: 0.0, alpha: 0.14).setFill()
    NSBezierPath(roundedRect: shadowRect, xRadius: 8, yRadius: 8).fill()

    // 淡黃色橫線便條紙
    let noteRect = topRect(x: 68, y: 60, w: cw - 140, h: ch - 128, canvasH: ch)
    NSColor(calibratedRed: 0.996, green: 0.965, blue: 0.785, alpha: 1).setFill()
    NSBezierPath(roundedRect: noteRect, xRadius: 6, yRadius: 6).fill()

    // 橫線
    NSColor(calibratedRed: 0.86, green: 0.81, blue: 0.56, alpha: 0.85).setStroke()
    for lineY in stride(from: 175.0, through: 640.0, by: 66.0) {
      let path = NSBezierPath()
      path.move(to: NSPoint(x: 102, y: ch - CGFloat(lineY)))
      path.line(to: NSPoint(x: cw - 106, y: ch - CGFloat(lineY)))
      path.lineWidth = 1.4
      path.stroke()
    }

    // 上方膠帶裝飾
    NSColor(calibratedRed: 0.94, green: 0.94, blue: 0.92, alpha: 0.72).setFill()
    NSBezierPath(rect: topRect(x: cw / 2 - 90, y: 34, w: 180, h: 48, canvasH: ch)).fill()

    let bluePen = NSColor(calibratedRed: 0.11, green: 0.21, blue: 0.45, alpha: 0.96)
    let darkRedPen = NSColor(calibratedRed: 0.62, green: 0.14, blue: 0.14, alpha: 0.96)

    drawText(
      "12/01 照護交接備忘（範例）",
      rect: topRect(x: 112, y: 98, w: cw - 224, h: 56, canvasH: ch),
      font: loadFont(candidates: handBold, size: 36),
      color: bluePen
    )

    let lines: [(String, CGFloat, NSColor)] = [
      ("• 08:30 早餐後給溫開水 200ml", 188, bluePen),
      ("• 14:00 陪範例阿公散步 20 分鐘", 254, bluePen),
      ("• Sore jam 17:00 cek suhu badan", 320, bluePen),
      ("• 體溫超過 37.5 度請馬上告訴家屬", 386, darkRedPen),
      ("• 晚餐前提醒先量一次血壓", 452, bluePen),
      ("Terima kasih banyak!", 528, bluePen)
    ]

    let bodyFont = loadFont(candidates: handRegular, size: 31)
    for (text, y, color) in lines {
      drawText(
        text,
        rect: topRect(x: 112, y: y, w: cw - 224, h: 52, canvasH: ch),
        font: bodyFont,
        color: color
      )
    }

    drawText(
      "（測試用虛構便利貼）",
      rect: topRect(x: 112, y: 604, w: cw - 224, h: 36, canvasH: ch),
      font: loadFont(candidates: handRegular, size: 20),
      color: NSColor(calibratedRed: 0.45, green: 0.42, blue: 0.32, alpha: 0.9),
      alignment: .right
    )

    ctx.restoreGState()
  }

  savePNG(rep, to: "caregiver-note.png")
}

generatePrescription()
generateBlurryUnreadable()
generateCaregiverNote()
