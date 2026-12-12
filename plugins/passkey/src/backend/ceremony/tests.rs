use super::*;

#[test]
fn exact_origin_and_https_policy() {
    for origin in [
        "https://nexus.example",
        "https://nexus.example:8443",
        "http://localhost:8090",
    ] {
        assert!(relying_party(origin).is_ok());
    }
    for origin in [
        "https://127.0.0.1",
        "https://nexus.example/",
        "https://name@nexus.example",
        "http://nexus.example",
        "https://nexus.example/a",
        "file:///tmp",
    ] {
        assert!(matches!(relying_party(origin), Err(UNAVAILABLE)));
    }
}

#[test]
fn expired_challenges_are_removed_before_limiting() {
    let req = Request::default();
    let mut map: HashMap<_, _> = (0..MAX_PENDING)
        .map(|i| (i.to_string(), Pending::new(&req, ())))
        .collect();
    assert_eq!(capacity(&mut map), Err(Problem(429, "PASSKEY_BUSY")));
    map.get_mut("0").unwrap().deadline = Instant::now();
    assert_eq!(take(&mut map, "0", &req), Err(EXPIRED));
    assert_eq!(capacity(&mut map), Ok(()));
    assert_eq!(map.len(), MAX_PENDING - 1);
}
