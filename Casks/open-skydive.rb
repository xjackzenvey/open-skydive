cask "open-skydive" do
  version "0.6.4"
  sha256 "95dd198da3f94925ba51d945c61cd8297b2d9f2562bd92469f5246ba1b2aac11"

  url "https://github.com/Valen-Team/open-skydive/releases/download/v#{version}/Open-Skydive-#{version}-mac-arm64.dmg"
  name "Open Skydive"
  desc "Steer a desktop with speech, text and live annotations"
  homepage "https://github.com/Valen-Team/open-skydive"

  depends_on arch: :arm64
  depends_on macos: ">= :sonoma"

  app "Open Skydive.app"

  zap trash: [
    "~/Library/Application Support/open-skydive",
    "~/Library/Preferences/org.valenteam.open-skydive.plist",
    "~/.cache/open-skydive",
  ]
end
