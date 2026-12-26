-- Scanner.lua — Real-time batch-50 AH scanner, live order-book verification,
-- and 100% manual 1-press purchase workflow for WoW Forever (C_AuctionHouse).
local _, FRS = ...
local AH = C_AuctionHouse

local S = {
  open = false,
  running = false,
  status = "Open the Auction House to scan.",
  batches = {},
  batchIndex = 0,
  verifyQueue = {},
  verifySet = {},
  deals = {},
  byId = {},
  selected = nil,
  order = nil,          -- active manual purchase { deal, phase="quote"|"confirm"|"sent", ... }
  boughtAuctions = {},  -- [auctionID] = true
  skipped = {},         -- [itemID] = price skipped this session
}
FRS.Scanner = S

local BATCH_SIZE = 50
local priceSort = { { sortOrder = Enum.AuctionHouseSortOrder.Price, reverseSort = false } }
local itemSort = { { sortOrder = Enum.AuctionHouseSortOrder.Buyout, reverseSort = false } }

local ticker = nil
local nextActionAt = 0
local browseWait = nil     -- { ids = {}, deadline = t }
local detailWait = nil     -- { id = n, kind = "commodity"|"item", key = key, deadline = t }
local sendingBrowse = false
local ownCall = false
local foreignUntil = 0

local function positive(n)
  return not (issecretvalue and issecretvalue(n)) and type(n) == "number" and n > 0
end

local function available(row)
  return row and not row.containsOwnerItem and not row.containsAccountItem and not positive(row.numOwnerItems)
end

local function callAH(fn, ...)
  local prev = ownCall
  ownCall = true
  local ok, res = pcall(fn, ...)
  ownCall = prev
  return ok and res ~= false, res
end

local function playAlert(kind)
  if not (FRS.db and FRS.db.sound and PlaySound) then return end
  local id = (kind == "bought") and (SOUNDKIT and SOUNDKIT.LOOT_WINDOW_COIN_SOUND or 120)
    or (SOUNDKIT and SOUNDKIT.READY_CHECK or 8960)
  pcall(PlaySound, id, "Master")
end

local function setStatus(msg)
  S.status = msg
  FRS.Fire("STATUS", msg)
end

function S.RebuildBatches()
  local ids = {}
  if FRS.db and type(FRS.db.targets) == "table" then
    for id in pairs(FRS.db.targets) do
      ids[#ids + 1] = id
    end
  end
  table.sort(ids)
  local batches = {}
  for i = 1, #ids, BATCH_SIZE do
    local b = {}
    for j = i, math.min(i + BATCH_SIZE - 1, #ids) do
      b[#b + 1] = ids[j]
    end
    batches[#batches + 1] = b
  end
  S.batches = batches
  S.batchIndex = 0
end

local function sortDeals()
  local list = {}
  local now = GetTime()
  for id, d in pairs(S.byId) do
    -- Expire stale deals older than 45s unless selected or mid-purchase
    if now - (d.foundAt or 0) > 45 and d ~= S.selected and not (S.order and S.order.deal == d) then
      S.byId[id] = nil
    else
      list[#list + 1] = d
    end
  end
  table.sort(list, function(a, b)
    if a.isVendor ~= b.isVendor then return a.isVendor == true end
    if a.netProfit ~= b.netProfit then return a.netProfit > b.netProfit end
    return a.id < b.id
  end)
  S.deals = list
  if S.selected and not S.byId[S.selected.id] then
    S.selected = nil
  end
  if not S.selected and #list > 0 then
    S.selected = list[1]
  end
  FRS.Fire("DEALS")
end

local function enqueueVerify(id)
  if S.verifySet[id] then return end
  if detailWait and detailWait.id == id then return end
  S.verifySet[id] = true
  S.verifyQueue[#S.verifyQueue + 1] = id
end

local function clearDeal(id)
  if S.byId[id] then
    S.byId[id] = nil
    sortDeals()
  end
end

local function recordDeal(deal)
  local prev = S.byId[deal.id]
  if S.skipped[deal.id] and S.skipped[deal.id] == deal.unitPrice then
    return
  end
  deal.foundAt = GetTime()
  local isNew = (not prev) or (deal.unitPrice < prev.unitPrice)
  S.byId[deal.id] = deal
  sortDeals()
  if isNew then
    playAlert("snipe")
    if UIErrorsFrame and UIErrorsFrame.AddMessage then
      local tag = deal.isVendor and "VENDOR FREE GOLD" or "SNIPE"
      pcall(UIErrorsFrame.AddMessage, UIErrorsFrame,
        string.format("FlipRadar %s: %s x%d (+%s)", tag, deal.name, deal.qty, FRS.Money(deal.netProfit)),
        0.75, 0.49, 1.0)
    end
  end
end

-- ——— Live Order-Book Verification (Commodity & Item) ———

local function evaluateCommodity(id, target)
  local levels = {}
  local n = AH.GetNumCommoditySearchResults(id) or 0
  for i = 1, n do
    local r = AH.GetCommoditySearchResultInfo(id, i)
    if r and r.itemID == id and positive(r.unitPrice) and positive(r.quantity) then
      local q = r.quantity - (r.numOwnerItems or 0)
      if q > 0 then
        levels[#levels + 1] = { u = r.unitPrice, q = q }
      end
    end
  end
  if #levels == 0 then clearDeal(id) return end
  table.sort(levels, function(a, b) return a.u < b.u end)

  local funds = GetMoney() or 0
  local budget = (FRS.db.maxSpend or 0) > 0 and math.min(funds, FRS.db.maxSpend) or funds
  local name, link, quality, icon, liveVendor = FRS.ItemMeta(id)
  local vendor = math.max(target.v or 0, liveVendor or 0)

  -- Lane 0: Guaranteed below-vendor commodity stack
  if vendor > 0 and levels[1].u < vendor then
    local qty, cost = 0, 0
    for _, lv in ipairs(levels) do
      if lv.u >= vendor then break end
      local take = math.min(lv.q, math.floor((budget - cost) / lv.u))
      if take <= 0 then break end
      qty, cost = qty + take, cost + take * lv.u
    end
    local net = vendor * qty - cost
    if qty > 0 and net >= (FRS.db.minProfit or 2500) then
      recordDeal({
        id = id, kind = "commodity", isVendor = true,
        name = name, link = link, quality = quality, icon = icon,
        qty = qty, unitPrice = levels[1].u, maxUnit = vendor - 1, cost = cost,
        wallPrice = vendor, anchor = vendor, safeExit = vendor,
        netProfit = net, roiPct = math.floor((net / math.max(1, cost)) * 100 + 0.5),
      })
      return
    end
  end

  -- Lane 1: Real-time AH Flip with live wall verification
  if levels[1].u > target.max then clearDeal(id) return end
  local qty, cost, wallPrice, wallUnits = 0, 0, nil, 0
  for _, lv in ipairs(levels) do
    if lv.u <= target.max then
      local take = math.min(lv.q, math.floor((budget - cost) / lv.u))
      if take > 0 then
        qty, cost = qty + take, cost + take * lv.u
      end
    else
      if not wallPrice then wallPrice = lv.u end
      if lv.u <= wallPrice * 1.30 then wallUnits = wallUnits + lv.q end
    end
  end
  if qty <= 0 then clearDeal(id) return end
  -- Require live wall confirmation (>= +12% above cheapest, >= 2 units behind)
  if not wallPrice or wallPrice < levels[1].u * 1.12 or wallUnits < 2 then
    clearDeal(id)
    return
  end
  local anchor = math.min(wallPrice, target.anc or wallPrice)
  local safeExit = math.floor(anchor * 0.99 + 0.5)
  local net = math.floor(safeExit * FRS.AH_CUT) * qty - cost
  if net < (FRS.db.minProfit or 2500) then clearDeal(id) return end

  recordDeal({
    id = id, kind = "commodity", isVendor = false,
    name = name, link = link, quality = quality, icon = icon,
    qty = qty, unitPrice = levels[1].u, maxUnit = target.max, cost = cost,
    wallPrice = wallPrice, anchor = anchor, safeExit = safeExit,
    netProfit = net, roiPct = math.floor((net / math.max(1, cost)) * 100 + 0.5),
  })
end

local function evaluateItem(id, key, target)
  local list = {}
  local n = AH.GetNumItemSearchResults(key) or 0
  for i = 1, n do
    local r = AH.GetItemSearchResultInfo(key, i)
    if available(r) and r.itemKey and r.itemKey.itemID == id
       and positive(r.auctionID) and positive(r.buyoutAmount) and positive(r.quantity)
       and not S.boughtAuctions[r.auctionID] then
      list[#list + 1] = {
        auctionID = r.auctionID,
        buyout = r.buyoutAmount,
        qty = r.quantity,
        u = math.floor(r.buyoutAmount / r.quantity),
        link = r.itemLink,
      }
    end
  end
  if #list == 0 then clearDeal(id) return end
  table.sort(list, function(a, b) return a.u < b.u end)

  local cheap = list[1]
  local funds = GetMoney() or 0
  local budget = (FRS.db.maxSpend or 0) > 0 and math.min(funds, FRS.db.maxSpend) or funds
  if cheap.buyout > budget then clearDeal(id) return end

  local name, link, quality, icon, liveVendor = FRS.ItemMeta(id)
  local vendor = math.max(target.v or 0, liveVendor or 0)

  -- Lane 0: Guaranteed below-vendor single auction
  if vendor > 0 and cheap.u < vendor then
    local net = vendor * cheap.qty - cheap.buyout
    if net >= (FRS.db.minProfit or 2500) then
      recordDeal({
        id = id, kind = "item", key = key, auctionID = cheap.auctionID, isVendor = true,
        name = name, link = cheap.link or link, quality = quality, icon = icon,
        qty = cheap.qty, unitPrice = cheap.u, maxUnit = vendor - 1, cost = cheap.buyout,
        wallPrice = vendor, anchor = vendor, safeExit = vendor,
        netProfit = net, roiPct = math.floor((net / math.max(1, cheap.buyout)) * 100 + 0.5),
      })
      return
    end
  end

  -- Lane 1: Real-time AH Flip with wall coherence & 24h deposit guard
  if cheap.u > target.max then clearDeal(id) return end
  local wallPrice, wallListings = nil, 0
  for i = 2, #list do
    local x = list[i]
    if x.u > cheap.u * 1.10 then
      if not wallPrice then wallPrice = x.u end
      if x.u <= wallPrice * 1.30 then wallListings = wallListings + 1 end
    end
  end
  -- Require coherent wall (either >= 2 sellers within +30%, or 1 seller confirmed by v3 anchor)
  if not wallPrice then clearDeal(id) return end
  if wallListings < 2 and target.anc and wallPrice > target.anc * 1.15 then
    wallPrice = target.anc
  end
  local anchor = math.min(wallPrice, target.anc or wallPrice)
  local safeExit = math.floor(anchor * 0.99 + 0.5)
  local net = math.floor(safeExit * FRS.AH_CUT) * cheap.qty - cheap.buyout
  local dep24h = vendor > 0 and (math.floor(vendor * FRS.DEPOSIT_24H) * cheap.qty) or 0
  if net < (FRS.db.minProfit or 2500) or (dep24h > 0 and net < dep24h) then
    clearDeal(id)
    return
  end

  recordDeal({
    id = id, kind = "item", key = key, auctionID = cheap.auctionID, isVendor = false,
    name = name, link = cheap.link or link, quality = quality, icon = icon,
    qty = cheap.qty, unitPrice = cheap.u, maxUnit = target.max, cost = cheap.buyout,
    wallPrice = wallPrice, anchor = anchor, safeExit = safeExit,
    netProfit = net, roiPct = math.floor((net / math.max(1, cheap.buyout)) * 100 + 0.5),
  })
end

-- ——— Scanning Loop ———

local function sendVerify(id)
  local key = AH.MakeItemKey(id)
  local info = AH.GetItemKeyInfo(key)
  if not info then
    if C_Item and C_Item.RequestLoadItemDataByID then pcall(C_Item.RequestLoadItemDataByID, id) end
    return false
  end
  local kind = info.isCommodity and "commodity" or "item"
  detailWait = { id = id, kind = kind, key = key, resultKey = key, deadline = GetTime() + 5 }
  local ok = pcall(AH.SendSearchQuery, key, info.isCommodity and priceSort or itemSort, true)
  if not ok then detailWait = nil return false end
  setStatus("Verifying live book: " .. (FRS.ItemMeta(id)))
  return true
end

local function sendNextBatch()
  if #S.batches == 0 then
    setStatus("No targets loaded. Click IMPORT or run sync.")
    return false
  end
  S.batchIndex = (S.batchIndex % #S.batches) + 1
  local batch = S.batches[S.batchIndex]
  local keys, idSet = {}, {}
  for i = 1, #batch do
    local id = batch[i]
    keys[#keys + 1] = AH.MakeItemKey(id)
    idSet[id] = true
  end
  browseWait = { ids = idSet, deadline = GetTime() + 5 }
  sendingBrowse = true
  local ok = pcall(AH.SearchForItemKeys, keys, {})
  sendingBrowse = false
  if not ok then browseWait = nil return false end
  setStatus(string.format("Scanning batch %d/%d (%d targets) · Data %s",
    S.batchIndex, #S.batches, FRS.TargetCount(), FRS.AgeText(FRS.db.updated)))
  return true
end

local function finishOrder(ok, msg, cancelQuote)
  local o = S.order
  S.order = nil
  if cancelQuote and o and o.kind == "commodity" and o.phase == "confirm" and S.open then
    callAH(AH.CancelCommoditiesPurchase)
  end
  if ok and o then
    if o.deal.auctionID then S.boughtAuctions[o.deal.auctionID] = true end
    FRS.db.boughtCount = (FRS.db.boughtCount or 0) + o.deal.qty
    FRS.db.boughtCopper = (FRS.db.boughtCopper or 0) + (o.total or o.deal.cost)
    playAlert("bought")
    FRS.Print(msg)
    clearDeal(o.deal.id)
  elseif msg then
    FRS.Print("|cffff6b6b" .. msg .. "|r")
    if o and o.deal then clearDeal(o.deal.id) end
  end
  if msg then setStatus(msg) end
  FRS.Fire("ORDER")
end

local function tick()
  local now = GetTime()
  if S.order then
    if now >= S.order.deadline then
      finishOrder(false, "Purchase timed out / expired.", true)
    end
    return
  end
  if not S.open or not S.running or InCombatLockdown() or now < foreignUntil then return end
  if browseWait and now >= browseWait.deadline then browseWait = nil end
  if detailWait and now >= detailWait.deadline then detailWait = nil end
  if browseWait or detailWait then return end
  if now < nextActionAt then return end
  if not AH.IsThrottledMessageSystemReady() then return end

  nextActionAt = now + math.max(0.35, tonumber(FRS.db.interval) or 0.65)
  if #S.verifyQueue > 0 then
    local id = table.remove(S.verifyQueue, 1)
    S.verifySet[id] = nil
    if sendVerify(id) then return end
  end
  sendNextBatch()
end

function S.Start()
  if not S.open then setStatus("Open the Auction House first.") return end
  if FRS.TargetCount() == 0 then setStatus("No targets loaded. Click IMPORT first.") return end
  S.RebuildBatches()
  S.running = true
  nextActionAt = GetTime()
  setStatus("Starting real-time batch-50 scan...")
  FRS.Fire("RUN_STATE", true)
end

function S.Stop()
  S.running = false
  browseWait, detailWait = nil, nil
  wipe(S.verifyQueue)
  wipe(S.verifySet)
  setStatus("Paused.")
  FRS.Fire("RUN_STATE", false)
end

function S.Toggle()
  if S.running then S.Stop() else S.Start() end
end

function S.Select(deal)
  if S.order and S.order.deal ~= deal then
    finishOrder(false, "Cancelled previous quote.", true)
  end
  S.selected = deal
  FRS.Fire("DEALS")
end

function S.SkipSelected()
  local d = S.selected
  if not d then return end
  if S.order and S.order.deal == d then finishOrder(false, "Skipped.", true) end
  S.skipped[d.id] = d.unitPrice
  clearDeal(d.id)
end

-- 100% manual hardware-triggered purchase (BUY click or SPACE press)
function S.BuySelected()
  if not S.open or InCombatLockdown() or GetTime() < foreignUntil then return false end

  -- Step 2 for commodities: confirm quoted total
  if S.order and S.order.phase == "confirm" then
    local o = S.order
    local ok = callAH(AH.ConfirmCommoditiesPurchase, o.deal.id, o.deal.qty)
    if not ok then
      finishOrder(false, "AH rejected commodity confirmation.", true)
      return false
    end
    o.phase = "sent"
    o.deadline = GetTime() + 12
    setStatus("Confirming purchase...")
    FRS.Fire("ORDER")
    return true
  end

  if S.order then return false end
  local d = S.selected or S.deals[1]
  if not d then return false end
  S.selected = d
  if (GetMoney() or 0) < d.cost then
    setStatus("Not enough gold (" .. FRS.Money(d.cost) .. " needed).")
    return false
  end

  -- Clear any in-flight scan query so purchase takes priority
  browseWait, detailWait = nil, nil

  if d.kind == "commodity" then
    local ok = callAH(AH.StartCommoditiesPurchase, d.id, d.qty)
    if not ok then
      setStatus("Could not request commodity quote.")
      return false
    end
    S.order = { deal = d, kind = "commodity", phase = "quote", deadline = GetTime() + 10 }
    setStatus("Getting live server quote...")
    FRS.Fire("ORDER")
    return true
  else
    local ok = callAH(AH.PlaceBid, d.auctionID, d.cost)
    if not ok then
      setStatus("Could not buy auction (already sold?).")
      clearDeal(d.id)
      return false
    end
    S.order = { deal = d, kind = "item", phase = "sent", total = d.cost, deadline = GetTime() + 12 }
    setStatus("Buying " .. d.name .. "...")
    FRS.Fire("ORDER")
    return true
  end
end

-- ——— Hooks & Events ———

for _, method in ipairs({ "SearchForItemKeys", "SendBrowseQuery", "SearchForFavorites" }) do
  if AH and AH[method] then
    hooksecurefunc(AH, method, function()
      if not sendingBrowse then browseWait = nil end
    end)
  end
end

for method, action in pairs({
  StartCommoditiesPurchase = "start",
  ConfirmCommoditiesPurchase = "confirm",
  CancelCommoditiesPurchase = "cancel",
}) do
  if AH and AH[method] then
    local act = action
    hooksecurefunc(AH, method, function()
      if ownCall or not S.open then return end
      if S.order and S.order.phase == "confirm" then
        finishOrder(false, "Another AH window took over the quote.", false)
      end
      foreignUntil = (act == "cancel") and 0 or (GetTime() + 15)
    end)
  end
end

local ev = CreateFrame("Frame")
for _, e in ipairs({
  "AUCTION_HOUSE_SHOW", "AUCTION_HOUSE_CLOSED", "PLAYER_LEAVING_WORLD",
  "AUCTION_HOUSE_BROWSE_RESULTS_UPDATED", "AUCTION_HOUSE_BROWSE_RESULTS_ADDED",
  "COMMODITY_SEARCH_RESULTS_UPDATED", "ITEM_SEARCH_RESULTS_UPDATED",
  "COMMODITY_PRICE_UPDATED", "COMMODITY_PRICE_UNAVAILABLE",
  "COMMODITY_PURCHASE_SUCCEEDED", "COMMODITY_PURCHASE_FAILED",
  "AUCTION_HOUSE_PURCHASE_COMPLETED", "AUCTION_HOUSE_SHOW_ERROR",
  "PLAYER_REGEN_DISABLED",
}) do
  pcall(ev.RegisterEvent, ev, e)
end

ev:SetScript("OnEvent", function(_, event, a, b)
  if event == "AUCTION_HOUSE_SHOW" then
    S.open = true
    S.RebuildBatches()
    if not ticker then ticker = C_Timer.NewTicker(0.2, tick) end
    setStatus(string.format("Ready (%d targets · Data %s). Press START.",
      FRS.TargetCount(), FRS.AgeText(FRS.db and FRS.db.updated)))
    FRS.Fire("AH_OPEN", true)

  elseif event == "AUCTION_HOUSE_CLOSED" or event == "PLAYER_LEAVING_WORLD" then
    S.open = false
    S.running = false
    if ticker then ticker:Cancel(); ticker = nil end
    browseWait, detailWait = nil, nil
    if S.order then finishOrder(false, nil, false) end
    wipe(S.deals); wipe(S.byId); wipe(S.verifyQueue); wipe(S.verifySet)
    S.selected = nil
    FRS.Fire("DEALS")
    FRS.Fire("RUN_STATE", false)
    FRS.Fire("AH_OPEN", false)

  elseif event == "PLAYER_REGEN_DISABLED" then
    if S.order and S.order.phase == "confirm" then
      finishOrder(false, "Combat started: quote cancelled.", true)
    end

  elseif event == "AUCTION_HOUSE_BROWSE_RESULTS_UPDATED" or event == "AUCTION_HOUSE_BROWSE_RESULTS_ADDED" then
    if not browseWait or not S.open then return end
    local targets = FRS.db and FRS.db.targets
    if targets then
      for _, row in ipairs(AH.GetBrowseResults() or {}) do
        local id = row.itemKey and row.itemKey.itemID
        local t = id and browseWait.ids[id] and targets[id]
        if t and positive(row.minPrice) then
          if row.minPrice <= t.max or (t.v and t.v > 0 and row.minPrice < t.v) then
            enqueueVerify(id)
          end
        end
      end
    end
    if AH.HasFullBrowseResults() then browseWait = nil end

  elseif event == "COMMODITY_SEARCH_RESULTS_UPDATED" then
    if detailWait and detailWait.kind == "commodity" and detailWait.id == a then
      local id = detailWait.id
      detailWait = nil
      local t = FRS.db and FRS.db.targets and FRS.db.targets[id]
      if t then evaluateCommodity(id, t) end
    end

  elseif event == "ITEM_SEARCH_RESULTS_UPDATED" then
    if detailWait and detailWait.kind == "item" and a and detailWait.id == a.itemID then
      local id = detailWait.id
      local key = (AH.GetNumItemSearchResults(detailWait.key) > 0) and detailWait.key or a
      detailWait = nil
      local t = FRS.db and FRS.db.targets and FRS.db.targets[id]
      if t then evaluateItem(id, key, t) end
    end

  elseif event == "COMMODITY_PRICE_UPDATED" then
    local o = S.order
    if not (o and o.kind == "commodity" and o.phase == "quote") then return end
    local unit, total = tonumber(a), tonumber(b)
    if not positive(total) then
      finishOrder(false, "Server did not return a quote.", true)
      return
    end
    -- Safety guard: never allow buying if price spiked above cap or > +2% over snapshot
    local maxAllowedTotal = math.floor(o.deal.cost * 1.02 + 0.5)
    if (unit and unit > o.deal.maxUnit) or total > maxAllowedTotal or total > (GetMoney() or 0) then
      callAH(AH.CancelCommoditiesPurchase)
      finishOrder(false, "Price rose before buy — quote safely cancelled.", false)
      return
    end
    o.phase = "confirm"
    o.total = total
    o.deadline = GetTime() + 20
    setStatus(string.format("Quoted %s x%d = %s — press SPACE or CONFIRM!", o.deal.name, o.deal.qty, FRS.Money(total)))
    FRS.Fire("ORDER")

  elseif event == "COMMODITY_PRICE_UNAVAILABLE" or event == "COMMODITY_PURCHASE_FAILED" then
    if S.order and S.order.kind == "commodity" then
      finishOrder(false, "Listing already sold.", false)
    end

  elseif event == "COMMODITY_PURCHASE_SUCCEEDED" then
    if S.order and S.order.kind == "commodity" and S.order.phase == "sent" then
      local o = S.order
      finishOrder(true, string.format("Bought %s x%d for %s!", o.deal.name, o.deal.qty, FRS.Money(o.total or o.deal.cost)), false)
    end

  elseif event == "AUCTION_HOUSE_PURCHASE_COMPLETED" then
    if S.order and S.order.kind == "item" and S.order.deal.auctionID == a then
      local o = S.order
      finishOrder(true, string.format("Bought %s x%d for %s!", o.deal.name, o.deal.qty, FRS.Money(o.total or o.deal.cost)), false)
    end

  elseif event == "AUCTION_HOUSE_SHOW_ERROR" then
    if S.order then
      finishOrder(false, "Auction House refused purchase (already gone?).", true)
    end
  end
end)

FRS.On("TARGETS_UPDATED", function()
  S.RebuildBatches()
  if S.open then
    setStatus(string.format("Loaded %d targets (%s).", FRS.TargetCount(), FRS.AgeText(FRS.db.updated)))
  end
end)
