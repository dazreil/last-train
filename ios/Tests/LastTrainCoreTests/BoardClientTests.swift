import Foundation
import Testing

@testable import LastTrainCore

/**
 `BoardClient` is the only part of Core that talks to the network, and until now nothing
 tested it. These tests run it against a stub instead of a server.

 The stub is a plain `URLProtocol`: no dependency, nothing recorded. Swift Testing runs
 tests in parallel, so a single shared handler would let one test answer another's
 request. Each test gets its own host instead, and the stub answers by host.

 What the stub cannot reach: `URLSession`'s cache. The `refresh` cache policy on the
 request is checked as a value, not as behaviour.
 */
@Suite("BoardClient")
struct BoardClientTests {

    // MARK: - Asking

    @Test("a board request names the station and the direction, and nothing more")
    func plainQuery() async throws {
        let stub = Stub(status: 200, body: Self.boardJSON)
        _ = try await stub.client.board(from: "UPM", direction: .east)

        let request = try #require(stub.lastRequest)
        #expect(request.url?.path() == "/api/v2/trains")
        #expect(Self.query(request) == ["from": "UPM", "direction": "east"])
        #expect(request.value(forHTTPHeaderField: "Accept") == "application/json")
    }

    @Test("every option the caller sets reaches the query")
    func fullQuery() async throws {
        let stub = Stub(status: 200, body: Self.boardJSON)
        _ = try await stub.client.board(
            from: "UPM", direction: .west, to: "FST", date: "2026-12-14",
            advanced: true, refresh: true
        )

        let request = try #require(stub.lastRequest)
        #expect(Self.query(request) == [
            "from": "UPM", "direction": "west", "to": "FST",
            "date": "2026-12-14", "advanced": "1", "refresh": "1",
        ])
    }

    @Test("a refresh skips the local cache; an ordinary request honours it")
    func refreshCachePolicy() async throws {
        let stub = Stub(status: 200, body: Self.boardJSON)

        _ = try await stub.client.board(from: "UPM", direction: .east)
        #expect(stub.lastRequest?.cachePolicy == .useProtocolCachePolicy)

        _ = try await stub.client.board(from: "UPM", direction: .east, refresh: true)
        #expect(stub.lastRequest?.cachePolicy == .reloadIgnoringLocalCacheData)
    }

    // MARK: - Answers

    @Test("a 200 with a good body decodes to the board")
    func success() async throws {
        let stub = Stub(status: 200, body: Self.boardJSON)
        let board = try await stub.client.board(from: "UPM", direction: .east)

        #expect(board.from.crs == "UPM")
        #expect(board.services.count == 1)
        #expect(board.lastTrain?.dep == "23:52")
    }

    /**
     The one decision here a person sees. "Realtime Trains rate limit reached" is a
     better thing to show than "429", so the server's own wording wins over the code.
     */
    @Test("an error with a JSON body shows the server's words, and keeps the retry time")
    func apiError() async throws {
        let stub = Stub(
            status: 429,
            body: #"{"error":"Realtime Trains rate limit reached","retryAfterSeconds":30}"#
        )

        let error = await #expect(throws: BoardClientError.self) {
            try await stub.client.board(from: "UPM", direction: .east)
        }
        #expect(error == .api("Realtime Trains rate limit reached", retryAfterSeconds: 30))
        #expect(error?.errorDescription == "Realtime Trains rate limit reached")
    }

    @Test("an error with no JSON body falls back to the status")
    func badStatus() async throws {
        let stub = Stub(status: 502, body: "<html>Bad Gateway</html>")

        let error = await #expect(throws: BoardClientError.self) {
            try await stub.client.board(from: "UPM", direction: .east)
        }
        #expect(error == .badStatus(502))
        #expect(error?.errorDescription == "The service had a problem. Try again in a moment.")
    }

    @Test("a 200 this version cannot read is undecodable, not a crash")
    func undecodable() async throws {
        let stub = Stub(status: 200, body: #"{"from":"not a station"}"#)

        let error = await #expect(throws: BoardClientError.self) {
            try await stub.client.board(from: "UPM", direction: .east)
        }
        guard case .undecodable = error else {
            Issue.record("expected .undecodable, got \(String(describing: error))")
            return
        }
    }

    // MARK: - No answer

    @Test("no connection to the deployment reads as unreachable")
    func unreachable() async throws {
        let stub = Stub(failure: URLError(.notConnectedToInternet))

        let error = await #expect(throws: BoardClientError.self) {
            try await stub.client.board(from: "UPM", direction: .east)
        }
        #expect(error == .unreachable)
    }

    @Test("no connection to localhost names the dev server, with its port")
    func devServerDown() async throws {
        let stub = Stub(failure: URLError(.cannotConnectToHost), host: "localhost")

        let error = await #expect(throws: BoardClientError.self) {
            try await stub.client.board(from: "UPM", direction: .east)
        }
        #expect(error == .devServerDown("localhost:\(stub.port)"))
    }

    /// A request the app called off must not put "Are you online?" on screen.
    @Test("a cancelled request is a cancellation, not a failure")
    func cancelled() async throws {
        let stub = Stub(failure: URLError(.cancelled))

        await #expect(throws: CancellationError.self) {
            try await stub.client.board(from: "UPM", direction: .east)
        }
    }

    // MARK: - The other routes share the same error rule

    @Test("the calls route also prefers the server's words")
    func callsAPIError() async throws {
        let stub = Stub(status: 404, body: #"{"error":"No such service"}"#)

        let error = await #expect(throws: BoardClientError.self) {
            try await stub.client.calls(for: "gb-nr:X", from: "UPM")
        }
        #expect(error == .api("No such service", retryAfterSeconds: nil))
        #expect(Self.query(try #require(stub.lastRequest)) == ["id": "gb-nr:X", "from": "UPM"])
    }

    @Test("the fast route always asks for cancelled trains")
    func fastQuery() async throws {
        let stub = Stub(status: 503, body: "")

        await #expect(throws: BoardClientError.badStatus(503)) {
            try await stub.client.fast(from: "UPM", to: "FST", later: true)
        }
        let request = try #require(stub.lastRequest)
        #expect(Self.query(request) == ["from": "UPM", "to": "FST", "later": "1", "cancelled": "1"])
        #expect(request.cachePolicy == .reloadIgnoringLocalCacheData)
    }

    // MARK: - Helpers

    static func query(_ request: URLRequest) -> [String: String] {
        let items = request.url
            .flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?
            .queryItems ?? []
        return Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
    }

    /// The smallest board the decoder accepts, with one last train.
    static let boardJSON = """
    {
      "from": { "crs": "UPM", "name": "Upminster", "locality": null },
      "direction": "east",
      "date": "2026-08-05",
      "mode": "normal",
      "firstDate": "2026-08-06",
      "services": [{
        "dep": "23:52", "depInstant": "2026-08-05T22:52:00.000Z",
        "toc": "CC", "tocName": "c2c", "destination": "Shoeburyness",
        "platform": "2", "isReplacementBus": false, "headcode": "2352",
        "serviceId": "gb-nr:23:52:2026-08-05", "role": "last"
      }],
      "directions": { "north": 0, "east": 1, "south": 0, "west": 0 },
      "available": ["east"],
      "unclassified": 0,
      "totalServices": 1,
      "towards": ["Shoeburyness"]
    }
    """
}

// MARK: - Stub

/**
 One canned answer, served to one host.

 Each instance takes a random port, so a test that uses `localhost` still has a key of
 its own. The port is never opened: the protocol answers before any socket does.
 */
final class Stub: Sendable {
    let host: String
    let port: Int
    let client: BoardClient

    init(status: Int = 200, body: String = "", failure: URLError? = nil, host: String? = nil) {
        self.host = host ?? "stub-\(UUID().uuidString.lowercased()).test"
        self.port = Int.random(in: 20_000...60_000)

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        let base = URL(string: "http://\(self.host):\(port)")!
        client = BoardClient(baseURL: base, session: URLSession(configuration: config))

        StubProtocol.register(
            key: Self.key(self.host, port),
            answer: .init(status: status, body: Data(body.utf8), failure: failure)
        )
    }

    var lastRequest: URLRequest? { StubProtocol.lastRequest(key: Self.key(host, port)) }

    static func key(_ host: String, _ port: Int?) -> String { "\(host):\(port ?? -1)" }
}

final class StubProtocol: URLProtocol, @unchecked Sendable {
    struct Answer {
        let status: Int
        let body: Data
        let failure: URLError?
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var answers: [String: Answer] = [:]
    nonisolated(unsafe) private static var requests: [String: URLRequest] = [:]

    static func register(key: String, answer: Answer) {
        lock.withLock { answers[key] = answer }
    }

    static func lastRequest(key: String) -> URLRequest? {
        lock.withLock { requests[key] }
    }

    private static func key(for request: URLRequest) -> String {
        Stub.key(request.url?.host() ?? "", request.url?.port)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let key = Self.key(for: request)
        let answer = Self.lock.withLock {
            Self.requests[key] = request
            return Self.answers[key]
        }
        guard let answer else {
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        if let failure = answer.failure {
            client?.urlProtocol(self, didFailWithError: failure)
            return
        }
        let response = HTTPURLResponse(
            url: request.url!, statusCode: answer.status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: answer.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
