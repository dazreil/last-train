import Foundation
import SwiftUI

import WidgetKit

import LastTrainCore

/**
 What is on screen, and how it got there.

 The app is opened in a hurry, usually for the same journey as last time — `PRODUCT.md`
 calls the repeat of the last query the common case — so the station and direction are
 remembered and the board starts loading the moment the app comes up. No submit button:
 one fewer tap.
 */
@MainActor
@Observable
final class BoardModel {
    var station: Station? {
        didSet {
            guard station != oldValue else { return }
            resetAutomaticDay()
            persist()
            scheduleLoad()
        }
    }

    var direction: Compass {
        didSet {
            guard direction != oldValue else { return }
            resetAutomaticDay()
            persist()
            scheduleLoad()
        }
    }

    /**
     Where you are going, when the bar has both halves.

     Reloads on change for the same reason `direction` does: it is half of the question,
     and a board answering the previous one is worse than no board. Held as a code rather
     than a `Station` because it is only ever passed through to the query.
     */
    var destinationCrs: String? {
        didSet {
            guard destinationCrs != oldValue else { return }
            scheduleLoad()
        }
    }

    private(set) var board: DepartureBoard?
    private(set) var isLoading = false
    private(set) var errorMessage: String?
    /// When the shown board was last fetched. Drives the "Updated HH:mm" stamp so a
    /// hurried reader on poor signal can trust the answer without checking elsewhere.
    private(set) var updatedAt: Date?

    /// Worth reloading on return to the app: the times are over a minute old, or the
    /// service day has rolled under the board since it was fetched — the after-midnight
    /// case where the header steps to the new day but the trains beneath it do not.
    var isStale: Bool {
        guard let board else { return false }
        if board.date != ServiceDay.currentServiceDate() { return true }
        guard let updatedAt else { return true }
        return Date().timeIntervalSince(updatedAt) > 60
    }

    /**
     Drop an automatic step on to tomorrow once the clock has caught up with it.

     `requestedDate` and `advancedFor` were only ever cleared by changing station or
     direction, so a step the app took by itself lived for the whole life of the process
     and was asked for again on every reload. Once it points at today or earlier it is
     no longer "the next service day", and asking for it pins the board to a settled day.
     A day you chose by hand is kept. Returns true when it dropped one, so the caller
     knows a reload is due.
     */
    @discardableResult
    func dropOvertakenStep() -> Bool {
        guard !isBrowsing, let requestedDate,
              requestedDate <= ServiceDay.currentServiceDate() else { return false }
        self.requestedDate = nil
        advancedFor = nil
        return true
    }

    /// The station-and-direction pair the automatic step is remembered against.
    private var stamp: String { "\(station?.crs ?? "-"):\(direction.rawValue)" }

    /**
     What is around you, after the nearest-station button.

     Kept rather than discarded once the field is filled, because the nearest station by
     straight line is not always the one you are standing on — at Barking or Stratford
     the platforms of two are within a few hundred metres of each other. The web app
     leaves the alternatives on screen for exactly this reason and so does this.
     */
    private(set) var nearby: [Nearby<Station>] = []
    private(set) var isLocating = false
    private(set) var locateError: String?

    /**
     The service day being asked for, or nil for whichever one is running.

     Normally nil — the server resolves the current service day, which keeps the 03:00
     rule in one place. It is only set when the day on screen turns out to be spent and
     the board moves on to the next one.
     */
    private(set) var requestedDate: String?

    /// Set once per station and direction, so a spent day is stepped over exactly once.
    private var advancedFor: String?

    /**
     True once the date has been stepped by hand rather than by the app.

     Kept apart from `requestedDate`, which is also set when a spent service day is
     stepped over automatically. The difference is only visible in the masthead — a way
     back to today is offered when *you* moved, and not when the board moved itself,
     because in that case today is the day whose trains have all gone.
     */
    private(set) var isBrowsing = false

    /// How far ahead the date can be stepped before the next tap comes back to today.
    /// Five days covers "next Saturday" from a weekday, which is the furthest anyone
    /// plans a last train home, and keeps the walk off dates the timetable does not
    /// cover yet.
    static let maximumDaysAhead = 5

    private let client: BoardClient
    private var inFlight: Task<Void, Never>?

    init(client: BoardClient = BoardClient(baseURL: AppConfig.apiBaseURL)) {
        self.client = client
        // Always where you left it. The home journey used to win at every launch, and iOS
        // relaunches an app it has closed in the background — so the board jumped away
        // from a train you were following. Home is reached by the clear button now, and
        // nothing moves without a tap.
        self.direction = SharedSelection.direction
        self.station = SharedSelection.station
        SharedSelection.clearDepartedPin()
    }

    /**
     Open on what the widget was showing.

     `lasttrain://board?from=UPM&direction=east`, written by the widget itself, so the
     tap lands on the same board rather than on whatever the app happened to be left on.
     Ignored unless both halves parse — a URL from outside the app is not to be trusted
     into a network request. True when the link was taken.
     */
    @discardableResult
    func open(_ url: URL) -> Bool {
        guard url.scheme == AppConfig.urlScheme,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let crs = components.queryItems?.first(where: { $0.name == "from" })?.value,
              let target = Stations.find(crs),
              let raw = components.queryItems?.first(where: { $0.name == "direction" })?.value,
              let heading = Compass(rawValue: raw)
        else { return false }

        direction = heading
        station = target
        return true
    }

    /**
     Availability, cached from the last board.

     Track topology does not change week to week, so the control keeps showing the
     directions it knew about while a new board loads. The alternative is four blocks
     flickering to empty and back on every refresh.
     */
    var available: Set<Compass> {
        Set(board?.available ?? [])
    }

    /// Where each direction goes. Every block names its own destination, not just the
    /// selected one — a direction only means something once you know where it leads.
    var towards: [Compass: String] {
        board?.towardsLabels ?? [:]
    }

    private var pendingLoad: Task<Void, Never>?

    /**
     Load once the current burst of changes has settled.

     A station, a direction and a destination often change together — at launch, on a
     swap, on a deep link — and each used to start its own request, every one but the last
     cancelled after it had already gone. Measured at launch: two requests, the first
     thrown away. Each change now restarts a 50 ms wait, so a burst costs one request and
     the wait is shorter than a frame or two.
     */
    func scheduleLoad() {
        pendingLoad?.cancel()
        pendingLoad = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(50))
            guard !Task.isCancelled else { return }
            await self?.load()
        }
    }

    func load(refresh: Bool = false) async {
        guard let station else {
            board = nil
            errorMessage = nil
            updatedAt = nil
            return
        }

        inFlight?.cancel()
        let task = Task { [client, direction] in
            isLoading = true
            errorMessage = nil
            do {
                let result = try await client.board(
                    from: station.crs,
                    direction: direction,
                    to: destinationCrs,
                    date: requestedDate,
                    // Only the *automatic* step past a spent day counts as advanced.
                    // `requestedDate` is also set by `stepForward`, and conflating the
                    // two told the server a day you had chosen to look at was the live
                    // one -- so browsing to tomorrow came back in the pre-service
                    // arrangement, first-three-then-last, instead of the last trains you
                    // opened it to see.
                    advanced: requestedDate != nil && !isBrowsing,
                    refresh: refresh
                )
                guard !Task.isCancelled else { return }
                board = result
                updatedAt = Date()
                followLiveTimes(result)
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                // Keep the last board and its "Updated" stamp on screen — the view dims them
                // behind the notice. On a platform with one bar of signal, stale times beat no
                // times, and the compass keeps the directions it knew rather than collapsing to
                // the one selected. Cleared only when the journey itself is (the guard above).
                errorMessage = (error as? BoardClientError)?.errorDescription
                    ?? error.localizedDescription
            }
            isLoading = false
        }
        inFlight = task
        await task.value

        await advancePastSpentDay()
    }

    /**
     Step over a service day that has nothing left in it.

     Between the last train and 03:00 the current service day is still today's, but
     every departure on it has been and gone — a board of times that have all passed
     answers nothing. The next service day is the one with trains in it, and asking for
     it puts the board in its pre-service arrangement: the first three trains, with that
     day's last train kept below them.

     This is the half of the behaviour that lives on the client rather than in
     `lib/board.ts`, because only the client knows the board is being read *now* rather
     than being browsed. It happens once per station and direction, so it cannot loop.
     */
    private func advancePastSpentDay() async {
        guard let board, station != nil else { return }
        guard board.date == ServiceDay.currentServiceDate() else { return }

        guard advancedFor != stamp else { return }
        guard Board.isServiceDaySpent(lastDeparture: board.lastTrain?.depInstant) else { return }

        advancedFor = stamp
        requestedDate = ServiceDay.addDays(board.date, 1)
        await load()
    }

    /**
     Fill the station from where you are.

     One fix, the nearest station, and the alternatives kept. Failure is shown next to
     the button rather than as a board error: not knowing where you are says nothing
     about the trains, and the field can always be typed into instead.
     */
    func locate() async {
        isLocating = true
        locateError = nil
        defer { isLocating = false }

        do {
            let position = try await LocationFinder.currentPosition()
            let found = Stations.nearest(
                to: position,
                limit: 4,
                within: Stations.plausibleRadiusMetres
            )

            guard let closest = found.first else {
                // Outside Great Britain, where the honest answer is that this app has
                // nothing to say -- rather than naming the nearest railhead on the
                // island regardless of which continent you are on.
                locateError = "No station near you."
                return
            }

            // The picker shows these and the person chooses; `closest` is only proof that
            // at least one station is in range, not a pick to make for them.
            _ = closest
            nearby = found
        } catch {
            nearby = []
            locateError = (error as? LocationFinder.Failure)?.errorDescription
                ?? error.localizedDescription
        }
    }

    /**
     The headcode the widget is following on this board, if any.

     Scoped to the station and direction, so a pin made at Upminster southbound does not
     reappear at Barking — headcodes are only unique within a route.
     */
    var pinnedHeadcode: String? {
        // Read so the view is told when a pin is forgotten: the pin itself lives in
        // shared defaults, which observation cannot see.
        _ = pinRevision
        guard let station else { return nil }
        // Matched on the board's own service day, so a pin made tonight never follows the
        // same train onto another day's board (BUG-004).
        return SharedSelection.pinnedHeadcode(for: station.crs, direction: direction, date: board?.date)
    }

    /**
     The train that has floated to the top, when one is pinned.

     Nil when nothing is followed, in which case the board leads with the last train as it
     always has. When a train *is* followed it takes the hero slot, red, and the last train
     drops back into the list keeping its own red label.
     */
    var pinnedService: BoardDeparture? {
        guard pinnedHeadcode != nil, let board else { return nil }
        return board.services.first(where: { isPinned($0) })
    }

    func isPinned(_ service: BoardDeparture) -> Bool {
        guard let token = service.pinToken else { return false }
        return token == pinnedHeadcode
    }

    /**
     Counts pin changes, so feedback can fire on the act rather than on the value.

     `pinnedHeadcode` is scoped to a station and direction, so it also changes when you
     move to another station — and a success tap for a pin you did not make is worse than
     none at all.
     */
    private(set) var pinChanges = 0

    /**
     Follow this train on the lock-screen widget, or stop following it.

     The widget only — not the Dynamic Island. A last train is usually hours off, and a Live
     Activity cannot be started for a train beyond `TrainActivityController.horizon`, so it
     would silently decline while the pill claimed to be following. The countdown belongs to
     Fast Train, whose trains are near; here the pin is the whole action, and it always
     takes. Following a train that is genuinely close still shows it on the widget.
     */
    func setPin(_ service: BoardDeparture, following: Bool) {
        pinChanges += 1
        guard let station else { return }
        SharedSelection.setPin(
            following ? service.pinToken : nil,
            crs: station.crs,
            direction: direction,
            until: following ? ServiceDay.instant(from: service.liveDepInstant) : nil,
            date: following ? board?.date : nil
        )
        WidgetCenter.shared.reloadAllTimelines()
    }

    /**
     Carry a board's live times to what outlives it.

     A followed train that is now running late must not be forgotten at its old time, so
     the pin's expiry moves with it. And the widget, which fetched its own board earlier,
     is told to fetch again whenever this board carries live news — a delay, a
     cancellation — so the lock screen does not keep the timetable's time.
     */
    private func followLiveTimes(_ board: DepartureBoard) {
        if let pinned = board.services.first(where: { isPinned($0) }),
           let instant = ServiceDay.instant(from: pinned.liveDepInstant) {
            SharedSelection.movePin(until: instant)
        }
        let hasLiveNews = board.services.contains {
            $0.expectedDep != nil || $0.delayed || $0.cancelled
        }
        if hasLiveNews { WidgetCenter.shared.reloadAllTimelines() }
    }

    /// Bumped when a pin changes other than by a tap here, so views re-read it.
    private var pinRevision = 0

    /**
     Unfollow a train that has already left. Called when the app opens or comes back.

     Fast Train's equivalent is `TrainActivityController.tidy`, which ends a Live Activity
     whose train has gone. This is the same rule for the Last Train pin. Not counted in
     `pinChanges`, so no haptic fires for an unfollow you did not make.
     */
    func clearDepartedPin() {
        guard SharedSelection.clearDepartedPin() else { return }
        pinRevision += 1
        WidgetCenter.shared.reloadAllTimelines()
    }

    /// Dismiss the alternatives once one has been taken, or the picker used.
    func clearNearby() {
        nearby = []
        locateError = nil
    }

    /// The service day on screen, before the board has loaded as well as after.
    var shownDate: String {
        board?.date ?? requestedDate ?? ServiceDay.currentServiceDate()
    }

    /// How many days ahead of the live service day the board is.
    var daysAhead: Int {
        ServiceDay.daysBetween(ServiceDay.currentServiceDate(), shownDate) ?? 0
    }

    /**
     Which day of the walk is on screen, counted from the live service day.

     **Zero whenever you have not moved it yourself**, which is not the same as
     `daysAhead`. After the last train and before 03:00 the board carries *tomorrow's*
     first train while the service day is still today's — `daysAhead` reads 1 there, and
     counting the walk from it skipped a day: the first tap stepped from what was on
     screen to the day after it, so tomorrow could not be reached at all.
     */
    var dayIndex: Int { isBrowsing ? daysAhead : 0 }

    /**
     Whether there is a way back to offer.

     True whenever the board is not showing the service day in progress, **however it got
     there**. That is the difference from `dayIndex > 0`: the app steps on to tomorrow by
     itself when a day runs out, and `dayIndex` is zero in that state, so keying the way
     back on it left a wrong automatic step with no exit but force-quitting.
     */
    var canReturnToToday: Bool { shownDate != ServiceDay.currentServiceDate() }

    /// The service day each step of the walk lands on, today being step zero.
    func date(atStep step: Int) -> String? {
        ServiceDay.addDays(ServiceDay.currentServiceDate(), step)
    }

    /// True on the furthest day the board reaches, where the next tap comes back to today
    /// rather than doing nothing.
    var stepWrapsToToday: Bool { dayIndex >= Self.maximumDaysAhead }

    /**
     Step the board on a day, and round to today at the end.

     The step used to stop dead on the last day, which left a control that looked
     pressable and was not. Past the last day it wraps, so the only two ways back to
     today are stepping off the end and the Today button — nothing else moves the date
     you chose.

     The automatic advance in `advancePastSpentDay` cannot fire once this has happened —
     it only runs while the board is showing the live service day — so the two cannot
     fight over the date.
     */
    func stepForward() {
        if stepWrapsToToday {
            returnToToday()
            return
        }
        // From the live service day, not from what is on screen -- see `dayIndex`.
        guard let next = date(atStep: dayIndex + 1) else { return }
        isBrowsing = true
        requestedDate = next
        Task { await load() }
    }

    /**
     Back to the service day in progress.

     **The stamp is set, not cleared.** Cleared, the load below would find today spent
     and `advancePastSpentDay` would step straight off it again: a button that visibly
     did nothing. Set, the step counts as already made for this pair, so asking for today
     lands on today. Changing station or direction still clears it.
     */
    func returnToToday() {
        requestedDate = nil
        isBrowsing = false
        advancedFor = stamp
        Task { await load() }
    }

    /**
     Drop a day the *app* stepped on to, and keep one you chose.

     Changing station or direction used to reset the date outright, so picking a
     direction while looking at Saturday threw you back to tonight — a day you had asked
     for, discarded by a tap that was about something else.

     A day reached automatically is different, and must still be dropped: whether *this*
     direction's service day is spent is a fresh question, and the answer at Upminster
     going west is not the answer going east. Clearing it lets the server resolve the
     live day again and `advancePastSpentDay` re-decide for the new pair.
     */
    private func resetAutomaticDay() {
        guard !isBrowsing else { return }
        requestedDate = nil
        advancedFor = nil
    }

    private func persist() {
        SharedSelection.store(station: station, direction: direction)
        // Only reaches a widget that has never been configured, which reads this as its
        // default. A configured one keeps its own station and is deliberately untouched.
        WidgetCenter.shared.reloadAllTimelines()
    }
}
