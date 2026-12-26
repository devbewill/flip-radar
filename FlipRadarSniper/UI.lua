-- UI.lua — Flat dark borderless FlipRadar UI (#0f0f0e / #bf7dff), import modal,
-- live deals list, and safe manual SPACE buy keybind.
local _, FRS = ...
local S = FRS.Scanner

local UI = {}
FRS.UI = UI

local W, H = 430, 390
local MAX_ROWS = 7
local ROW_H = 34

local C = {
  bg      = { 0.06, 0.06, 0.055, 0.96 },
  surface = { 0.10, 0.10, 0.09, 1.0 },
  surf2   = { 0.15, 0.15, 0.14, 1.0 },
  accent  = { 0.75, 0.49, 1.00, 1.0 },   -- #bf7dff
  profit  = { 0.29, 0.87, 0.50, 1.0 },   -- #4ade80
  danger  = { 1.00, 0.42, 0.42, 1.0 },
  text    = { 0.95, 0.95, 0.93, 1.0 },
  muted   = { 0.56, 0.56, 0.52, 1.0 },
}

local function makeBox(parent, w, h, color)
  local f = CreateFrame("Frame", nil, parent)
  f:SetSize(w, h)
  f.bg = f:CreateTexture(nil, "BACKGROUND")
  f.bg:SetAllPoints()
  f.bg:SetColorTexture(unpack(color or C.surface))
  return f
end

local function makeBtn(parent, name, label, w, h, bgColor, textColor)
  local b = CreateFrame("Button", name, parent)
  b:SetSize(w, h)
  b.bg = b:CreateTexture(nil, "BACKGROUND")
  b.bg:SetAllPoints()
  b.bg:SetColorTexture(unpack(bgColor or C.surface))
  b.hl = b:CreateTexture(nil, "HIGHLIGHT")
  b.hl:SetAllPoints()
  b.hl:SetColorTexture(1, 1, 1, 0.10)
  b.txt = b:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  b.txt:SetPoint("CENTER")
  b.txt:SetText(label)
  b.txt:SetTextColor(unpack(textColor or C.text))
  function b:SetBg(col) self.bg:SetColorTexture(unpack(col)) end
  function b:SetLabel(t) self.txt:SetText(t) end
  return b
end

-- Safe SPACE override: ONLY active when AH open, window shown, deal ready, out of combat, not typing
function UI.UpdateKeybind()
  if not UI.frame or InCombatLockdown() then return end
  ClearOverrideBindings(UI.frame)
  local want = S.open and UI.frame:IsShown() and FRS.db and FRS.db.spaceBuy
    and (not UI.importFrame or not UI.importFrame:IsShown())
    and (not GetCurrentKeyBoardFocus or not GetCurrentKeyBoardFocus())
    and ((S.order and S.order.phase == "confirm") or (#S.deals > 0))
  if want then
    SetOverrideBindingClick(UI.frame, true, "SPACE", "FlipRadarBuyBtn", "LeftButton")
  end
end

function UI.BuildImportModal(parent)
  local m = CreateFrame("Frame", "FlipRadarImportFrame", UIParent)
  m:SetSize(420, 210)
  m:SetPoint("CENTER")
  m:SetFrameStrata("DIALOG")
  m:EnableMouse(true)
  m:Hide()
  m.bg = m:CreateTexture(nil, "BACKGROUND")
  m.bg:SetAllPoints()
  m.bg:SetColorTexture(0.05, 0.05, 0.05, 0.98)

  local title = m:CreateFontString(nil, "OVERLAY", "GameFontNormal")
  title:SetPoint("TOPLEFT", 14, -12)
  title:SetText("|cffbf7dffIMPORT TARGETS|r  (paste FR1:... from Flip Radar)")

  local hint = m:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  hint:SetPoint("TOPLEFT", 14, -32)
  hint:SetTextColor(unpack(C.muted))
  hint:SetText("Click 'In-Game List' on Flip Radar web, then press Ctrl+V below and click Import.")

  local well = makeBox(m, 392, 108, C.surface)
  well:SetPoint("TOPLEFT", 14, -52)

  local eb = CreateFrame("EditBox", nil, well)
  eb:SetPoint("TOPLEFT", 8, -8)
  eb:SetPoint("BOTTOMRIGHT", -8, 8)
  eb:SetMultiLine(true)
  eb:SetAutoFocus(true)
  eb:SetFontObject(GameFontHighlightSmall)
  eb:SetMaxLetters(120000)
  eb:SetScript("OnEscapePressed", function() m:Hide() end)

  local msg = m:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  msg:SetPoint("BOTTOMLEFT", 14, 16)
  msg:SetTextColor(unpack(C.danger))

  local okBtn = makeBtn(m, nil, "IMPORT", 90, 26, C.accent, { 0.06, 0.06, 0.06, 1 })
  okBtn:SetPoint("BOTTOMRIGHT", -96, 12)
  okBtn:SetScript("OnClick", function()
    local n, err = FRS.ImportString(eb:GetText() or "")
    if n then
      FRS.Print(string.format("Imported %d targets successfully!", n))
      eb:SetText("")
      msg:SetText("")
      m:Hide()
    else
      msg:SetText(tostring(err))
    end
  end)

  local cancelBtn = makeBtn(m, nil, "CANCEL", 76, 26, C.surf2, C.text)
  cancelBtn:SetPoint("BOTTOMRIGHT", -14, 12)
  cancelBtn:SetScript("OnClick", function() m:Hide() end)

  m:SetScript("OnShow", function()
    msg:SetText("")
    eb:SetText("")
    eb:SetFocus()
    UI.UpdateKeybind()
  end)
  m:SetScript("OnHide", function()
    eb:ClearFocus()
    UI.UpdateKeybind()
  end)

  UI.importFrame = m
  return m
end

function UI.Build()
  if UI.frame then return UI.frame end

  local f = CreateFrame("Frame", "FlipRadarSniperFrame", UIParent)
  f:SetSize(W, H)
  f:SetPoint("CENTER", 320, 0)
  f:SetFrameStrata("HIGH")
  f:SetClampedToScreen(true)
  f:EnableMouse(true)
  f:SetMovable(true)
  f:RegisterForDrag("LeftButton")
  f:SetScript("OnDragStart", f.StartMoving)
  f:SetScript("OnDragStop", f.StopMovingOrSizing)
  f:Hide()

  f.bg = f:CreateTexture(nil, "BACKGROUND")
  f.bg:SetAllPoints()
  f.bg:SetColorTexture(unpack(C.bg))

  -- Top accent bar
  local bar = f:CreateTexture(nil, "ARTWORK")
  bar:SetPoint("TOPLEFT", 0, 0)
  bar:SetPoint("TOPRIGHT", 0, 0)
  bar:SetHeight(3)
  bar:SetColorTexture(unpack(C.accent))

  -- Header
  local title = f:CreateFontString(nil, "OVERLAY", "GameFontNormal")
  title:SetPoint("TOPLEFT", 14, -14)
  title:SetText("FLIP|cffbf7dffRADAR|r SNIPER  |cff8f8f85v" .. FRS.VERSION .. "|r")

  local closeBtn = makeBtn(f, nil, "X", 22, 22, C.surface, C.muted)
  closeBtn:SetPoint("TOPRIGHT", -10, -10)
  closeBtn:SetScript("OnClick", function() f:Hide() end)

  -- Control row
  f.startBtn = makeBtn(f, nil, "START SCAN", 104, 24, C.accent, { 0.06, 0.06, 0.06, 1 })
  f.startBtn:SetPoint("TOPLEFT", 14, -40)
  f.startBtn:SetScript("OnClick", function() S.Toggle() end)

  f.importBtn = makeBtn(f, nil, "IMPORT", 68, 24, C.surface, C.text)
  f.importBtn:SetPoint("LEFT", f.startBtn, "RIGHT", 6, 0)
  f.importBtn:SetScript("OnClick", function()
    if not UI.importFrame then UI.BuildImportModal(f) end
    UI.importFrame:Show()
  end)

  f.soundBtn = makeBtn(f, nil, "SND ON", 64, 24, C.surface, C.text)
  f.soundBtn:SetPoint("LEFT", f.importBtn, "RIGHT", 6, 0)
  f.soundBtn:SetScript("OnClick", function()
    FRS.db.sound = not FRS.db.sound
    UI.RefreshControls()
  end)

  f.spaceBtn = makeBtn(f, nil, "SPACE ON", 78, 24, C.surface, C.text)
  f.spaceBtn:SetPoint("LEFT", f.soundBtn, "RIGHT", 6, 0)
  f.spaceBtn:SetScript("OnClick", function()
    FRS.db.spaceBuy = not FRS.db.spaceBuy
    UI.RefreshControls()
    UI.UpdateKeybind()
  end)

  -- Status strip
  local statusBox = makeBox(f, W - 28, 22, C.surface)
  statusBox:SetPoint("TOPLEFT", 14, -72)
  f.statusTxt = statusBox:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  f.statusTxt:SetPoint("LEFT", 8, 0)
  f.statusTxt:SetPoint("RIGHT", -8, 0)
  f.statusTxt:SetJustifyH("LEFT")
  f.statusTxt:SetTextColor(unpack(C.muted))
  f.statusTxt:SetText(S.status)

  -- Deals list container
  local listY = -102
  f.rows = {}
  for i = 1, MAX_ROWS do
    local row = CreateFrame("Button", nil, f)
    row:SetSize(W - 28, ROW_H - 2)
    row:SetPoint("TOPLEFT", 14, listY - (i - 1) * ROW_H)
    row.bg = row:CreateTexture(nil, "BACKGROUND")
    row.bg:SetAllPoints()
    row.bg:SetColorTexture(unpack(C.surface))

    row.icon = row:CreateTexture(nil, "ARTWORK")
    row.icon:SetSize(24, 24)
    row.icon:SetPoint("LEFT", 5, 0)
    row.icon:SetTexCoord(0.08, 0.92, 0.08, 0.92)

    row.name = row:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
    row.name:SetPoint("TOPLEFT", row.icon, "TOPRIGHT", 8, -1)
    row.name:SetWidth(200)
    row.name:SetJustifyH("LEFT")
    row.name:SetWordWrap(false)

    row.sub = row:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
    row.sub:SetPoint("BOTTOMLEFT", row.icon, "BOTTOMRIGHT", 8, 1)
    row.sub:SetWidth(215)
    row.sub:SetJustifyH("LEFT")
    row.sub:SetTextColor(unpack(C.muted))

    row.profit = row:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
    row.profit:SetPoint("TOPRIGHT", -8, -3)
    row.profit:SetJustifyH("RIGHT")

    row.roi = row:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
    row.roi:SetPoint("BOTTOMRIGHT", -8, 2)
    row.roi:SetJustifyH("RIGHT")
    row.roi:SetTextColor(unpack(C.muted))

    row:SetScript("OnClick", function(self)
      if self.deal then S.Select(self.deal) end
    end)
    row:SetScript("OnEnter", function(self)
      if self.deal then
        GameTooltip:SetOwner(self, "ANCHOR_RIGHT")
        if self.deal.link then GameTooltip:SetHyperlink(self.deal.link)
        else GameTooltip:SetItemByID(self.deal.id) end
        GameTooltip:Show()
      end
    end)
    row:SetScript("OnLeave", function() GameTooltip:Hide() end)
    row:Hide()
    f.rows[i] = row
  end

  f.emptyTxt = f:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  f.emptyTxt:SetPoint("CENTER", 0, -6)
  f.emptyTxt:SetWidth(W - 60)
  f.emptyTxt:SetTextColor(unpack(C.muted))
  f.emptyTxt:SetText("Press START SCAN to monitor live AH deals in 50-item batches.\nVerified snipes will ping and light up here.")

  -- Bottom Buy Bar
  local buyBar = makeBox(f, W - 28, 42, C.surface)
  buyBar:SetPoint("BOTTOMLEFT", 14, 12)

  f.buyBtn = makeBtn(buyBar, "FlipRadarBuyBtn", "BUY [SPACE]", 150, 30, C.accent, { 0.06, 0.06, 0.06, 1 })
  f.buyBtn:SetPoint("RIGHT", -6, 0)
  f.buyBtn:SetScript("OnClick", function() S.BuySelected() end)

  f.skipBtn = makeBtn(buyBar, nil, "SKIP", 52, 30, C.surf2, C.muted)
  f.skipBtn:SetPoint("RIGHT", f.buyBtn, "LEFT", -6, 0)
  f.skipBtn:SetScript("OnClick", function() S.SkipSelected() end)

  f.selInfo = buyBar:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
  f.selInfo:SetPoint("LEFT", 8, 0)
  f.selInfo:SetPoint("RIGHT", f.skipBtn, "LEFT", -8, 0)
  f.selInfo:SetJustifyH("LEFT")
  f.selInfo:SetTextColor(unpack(C.text))
  f.selInfo:SetText("No active deal selected")

  f:SetScript("OnShow", function()
    UI.RefreshControls()
    UI.RefreshDeals()
    UI.UpdateKeybind()
  end)
  f:SetScript("OnHide", function()
    UI.UpdateKeybind()
  end)

  UI.frame = f
  return f
end

function UI.RefreshControls()
  local f = UI.frame
  if not f or not FRS.db then return end
  if S.running then
    f.startBtn:SetLabel("STOP SCAN")
    f.startBtn:SetBg(C.danger)
  else
    f.startBtn:SetLabel("START SCAN")
    f.startBtn:SetBg(C.accent)
  end
  f.soundBtn:SetLabel(FRS.db.sound and "SND ON" or "SND OFF")
  f.soundBtn.txt:SetTextColor(unpack(FRS.db.sound and C.profit or C.muted))
  f.spaceBtn:SetLabel(FRS.db.spaceBuy and "SPACE ON" or "SPACE OFF")
  f.spaceBtn.txt:SetTextColor(unpack(FRS.db.spaceBuy and C.accent or C.muted))
end

function UI.RefreshDeals()
  local f = UI.frame
  if not f then return end
  local deals = S.deals
  f.emptyTxt:SetShown(#deals == 0)
  for i = 1, MAX_ROWS do
    local row = f.rows[i]
    local d = deals[i]
    row.deal = d
    if d then
      row:Show()
      local sel = (S.selected == d)
      row.bg:SetColorTexture(unpack(sel and C.surf2 or C.surface))
      row.icon:SetTexture(d.icon or 134400)
      local tag = d.isVendor and "|cff4ade80[VENDOR]|r " or "|cffbf7dff[SNIPE]|r "
      row.name:SetText(tag .. d.name)
      row.name:SetTextColor(FRS.QualityColor(d.quality))
      row.sub:SetText(string.format("%dx %s  (wall %s)", d.qty, FRS.Money(d.unitPrice), FRS.Money(d.wallPrice)))
      row.profit:SetText("|cff4ade80+" .. FRS.Money(d.netProfit) .. "|r")
      row.roi:SetText("+" .. tostring(d.roiPct) .. "% ROI")
    else
      row:Hide()
    end
  end

  local o = S.order
  local sel = S.selected
  if o and o.phase == "confirm" then
    f.buyBtn:SetLabel("CONFIRM [SPACE]")
    f.buyBtn:SetBg(C.profit)
    f.selInfo:SetText(string.format("%s x%d = %s", o.deal.name, o.deal.qty, FRS.Money(o.total or o.deal.cost)))
  elseif sel then
    f.buyBtn:SetLabel(FRS.db.spaceBuy and "BUY [SPACE]" or "BUY NOW")
    f.buyBtn:SetBg(sel.isVendor and C.profit or C.accent)
    f.selInfo:SetText(string.format("%s x%d · Cost %s", sel.name, sel.qty, FRS.Money(sel.cost)))
  else
    f.buyBtn:SetLabel("BUY [SPACE]")
    f.buyBtn:SetBg(C.surf2)
    f.selInfo:SetText("Waiting for live snipe...")
  end
  UI.UpdateKeybind()
end

-- ——— Event Wiring ———

FRS.On("READY", function()
  UI.Build()
end)

FRS.On("STATUS", function(msg)
  if UI.frame then UI.frame.statusTxt:SetText(tostring(msg or "")) end
end)

FRS.On("RUN_STATE", function()
  UI.RefreshControls()
end)

FRS.On("DEALS", function()
  UI.RefreshDeals()
end)

FRS.On("ORDER", function()
  UI.RefreshDeals()
end)

FRS.On("AH_OPEN", function(isOpen)
  local f = UI.Build()
  if isOpen and FRS.db and FRS.db.autoOpen then
    f:ClearAllPoints()
    if AuctionHouseFrame and AuctionHouseFrame:IsShown() then
      f:SetPoint("TOPLEFT", AuctionHouseFrame, "TOPRIGHT", 8, 0)
    else
      f:SetPoint("CENTER", 320, 0)
    end
    f:Show()
  elseif not isOpen then
    f:Hide()
  end
  UI.UpdateKeybind()
end)

-- Slash commands: /frs, /flipradar
SLASH_FLIPRADARSNIPER1 = "/frs"
SLASH_FLIPRADARSNIPER2 = "/flipradar"
SlashCmdList["FLIPRADARSNIPER"] = function(msg)
  local cmd = (msg or ""):lower():match("^%s*(.-)%s*$")
  local f = UI.Build()
  if cmd == "start" then
    f:Show(); S.Start()
  elseif cmd == "stop" then
    S.Stop()
  elseif cmd == "status" then
    FRS.Print(string.format("v%s · %d targets (%s) · Bought this session: %d (%s)",
      FRS.VERSION, FRS.TargetCount(), FRS.AgeText(FRS.db.updated),
      FRS.db.boughtCount or 0, FRS.Money(FRS.db.boughtCopper or 0)))
  else
    if f:IsShown() then f:Hide() else f:Show() end
  end
end
