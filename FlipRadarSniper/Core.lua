-- Core.lua — SavedVariables, FR1 target import/sync, formatting, and event bus.
local ADDON, FRS = ...
_G.FlipRadarSniper = FRS

FRS.VERSION = "1.0.0"
FRS.AH_CUT = 0.95
FRS.DEPOSIT_24H = 0.30

FRS.DEFAULTS = {
  sound = true,
  spaceBuy = true,
  autoOpen = true,
  interval = 0.65,     -- seconds between AH queries (batch of 50 items per query!)
  minProfit = 2500,    -- 25s minimum net profit
  maxSpend = 0,        -- copper cap per buy; 0 = unlimited (uses player gold)
  updated = 0,
  region = "",
  realm = "",
  source = "none",
  targets = {},        -- [itemID] = { max = copper, anc = copper, v = vendorCopper, liq = 0..100, n = name }
  boughtCount = 0,
  boughtCopper = 0,
}

local listeners = {}

function FRS.On(event, fn)
  listeners[event] = listeners[event] or {}
  listeners[event][#listeners[event] + 1] = fn
end

function FRS.Fire(event, ...)
  local list = listeners[event]
  if not list then return end
  for i = 1, #list do
    pcall(list[i], ...)
  end
end

function FRS.Print(msg)
  if DEFAULT_CHAT_FRAME then
    DEFAULT_CHAT_FRAME:AddMessage("|cffbf7dffFlipRadar|r " .. tostring(msg))
  end
end

function FRS.Money(copper)
  copper = tonumber(copper) or 0
  local neg = copper < 0
  local abs = math.floor(math.abs(copper) + 0.5)
  local g = math.floor(abs / 10000)
  local s = math.floor((abs % 10000) / 100)
  local c = abs % 100
  local parts = {}
  if g > 0 then parts[#parts + 1] = g .. "|cffffd700g|r" end
  if s > 0 or g > 0 then parts[#parts + 1] = s .. "|cffc7c7cfs|r" end
  parts[#parts + 1] = c .. "|cffeda55fc|r"
  return (neg and "-" or "") .. table.concat(parts, " ")
end

function FRS.AgeText(ts)
  ts = tonumber(ts) or 0
  if ts <= 0 then return "no data" end
  local diff = math.max(0, (time and time() or 0) - ts)
  if diff < 60 then return diff .. "s ago" end
  if diff < 3600 then return math.floor(diff / 60) .. "m ago" end
  return math.floor(diff / 3600) .. "h ago"
end

function FRS.ItemMeta(id)
  local getInfo = (C_Item and C_Item.GetItemInfo) or GetItemInfo
  if getInfo then
    local name, link, quality, _, _, _, _, _, _, icon, sell = getInfo(id)
    if name then
      return name, link, quality or 1, icon, sell or 0
    end
  end
  local t = FRS.db and FRS.db.targets and FRS.db.targets[id]
  local fallbackName = (t and t.n and t.n ~= "" and t.n) or ("Item #" .. tostring(id))
  local getIcon = (C_Item and C_Item.GetItemIconByID) or GetItemIcon
  local icon = getIcon and getIcon(id) or 134400
  return fallbackName, nil, 1, icon, (t and t.v) or 0
end

function FRS.QualityColor(q)
  if q == 0 then return 0.56, 0.56, 0.56 end
  if q == 2 then return 0.29, 0.87, 0.50 end
  if q == 3 then return 0.43, 0.66, 1.00 end
  if q == 4 then return 0.75, 0.52, 0.99 end
  if q == 5 then return 0.98, 0.57, 0.24 end
  return 0.95, 0.95, 0.93
end

function FRS.TargetCount()
  local n = 0
  if FRS.db and type(FRS.db.targets) == "table" then
    for _ in pairs(FRS.db.targets) do n = n + 1 end
  end
  return n
end

-- Parse FR1:<unixSec>:<region>/<realm>|<id>:<max>:<anc>:<vendor>:<liq>,...
function FRS.ImportString(raw)
  if type(raw) ~= "string" then return nil, "Empty input" end
  local s = raw:match("^%s*(.-)%s*$")
  local ts, reg, rlm, body = s:match("^FR1:(%d+):([^/|]+)/([^|]+)|(.*)$")
  if not ts then
    return nil, "Invalid format (expected FR1:... from Flip Radar)"
  end
  local targets, count = {}, 0
  for entry in (body .. ","):gmatch("(.-),") do
    if entry ~= "" then
      local id, maxB, anc, v, liq = entry:match("^(%d+):(%d+):(%d+):(%d+):(%d+)$")
      id = tonumber(id)
      maxB = tonumber(maxB)
      anc = tonumber(anc)
      v = tonumber(v) or 0
      liq = tonumber(liq) or 0
      if id and id > 0 and maxB and maxB > 0 and anc and anc > 0 then
        local prev = FRS.db.targets and FRS.db.targets[id]
        targets[id] = { max = maxB, anc = anc, v = v, liq = liq, n = prev and prev.n or "" }
        count = count + 1
      end
    end
  end
  if count == 0 then
    return nil, "No valid targets found in string"
  end
  FRS.db.targets = targets
  FRS.db.updated = tonumber(ts) or (time and time() or 0)
  FRS.db.region = reg
  FRS.db.realm = rlm
  FRS.db.source = "paste"
  FRS.Fire("TARGETS_UPDATED", count)
  return count
end

function FRS.LoadSyncedData()
  local data = _G.FlipRadarSniperData
  if type(data) ~= "table" or type(data.targets) ~= "table" then return false end
  local ts = tonumber(data.updated) or 0
  if ts <= 0 then return false end
  -- Always prefer synced Data.lua when newer or equal to saved manual paste
  if ts >= (FRS.db.updated or 0) or FRS.TargetCount() == 0 then
    local targets, count = {}, 0
    for id, row in pairs(data.targets) do
      id = tonumber(id)
      if id and id > 0 and type(row) == "table" and tonumber(row.max) and tonumber(row.max) > 0 then
        targets[id] = {
          max = tonumber(row.max),
          anc = tonumber(row.anc) or tonumber(row.max),
          v = tonumber(row.v) or 0,
          liq = tonumber(row.liq) or 0,
          n = type(row.n) == "string" and row.n or "",
        }
        count = count + 1
      end
    end
    if count > 0 then
      FRS.db.targets = targets
      FRS.db.updated = ts
      FRS.db.region = tostring(data.region or "")
      FRS.db.realm = tostring(data.realm or "")
      FRS.db.source = "sync"
      return true, count
    end
  end
  return false
end

function FRS.Init()
  if type(FlipRadarSniperDB) ~= "table" then FlipRadarSniperDB = {} end
  local db = FlipRadarSniperDB
  for k, v in pairs(FRS.DEFAULTS) do
    if db[k] == nil then
      db[k] = (type(v) == "table") and {} or v
    end
  end
  if type(db.targets) ~= "table" then db.targets = {} end
  FRS.db = db
  local loaded, count = FRS.LoadSyncedData()
  if loaded then
    FRS.Print(string.format("Loaded %d synced targets (%s).", count, FRS.AgeText(db.updated)))
  end
  FRS.Fire("READY")
end

local boot = CreateFrame("Frame")
boot:RegisterEvent("ADDON_LOADED")
boot:SetScript("OnEvent", function(_, event, name)
  if event == "ADDON_LOADED" and name == ADDON then
    FRS.Init()
  end
end)
