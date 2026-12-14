use super::*;

type Item = (String, FileAttributes);

// russh-sftp reads through EOF and closes the server handle before returning
// ReadDir. Sort that enumeration once and retain only unconsumed entries.
async fn sorted(fs: &SftpSession, dir: &str) -> FileResult<Vec<Item>> {
    let mut items: Vec<_> = fs
        .read_dir(dir)
        .await
        .map_err(file_error)?
        .map(|entry| (entry.file_name(), entry.metadata()))
        .collect();
    items.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok(items)
}

pub(super) struct Listing {
    path: String,
    root: String,
    offset: u64,
    items: VecDeque<Item>,
}

struct Page {
    entries: Vec<Value>,
    budget: usize,
}

impl Page {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            budget: 1 << 20,
        }
    }

    fn push(&mut self, entry: Value) -> FileResult<bool> {
        let size = serde_json::to_vec(&entry).map_err(|_| FAILED)?.len() + 1;
        if self.entries.len() >= 1000 || size > self.budget {
            return Ok(false);
        }
        self.budget -= size;
        self.entries.push(entry);
        Ok(true)
    }
}

pub(super) async fn page(
    fs: &SftpSession,
    request: Request,
    listings: &mut HashMap<String, Listing>,
) -> FileResult<Value> {
    let id = request.cursor.filter(|id| !id.is_empty()).ok_or(INVALID)?;
    // Take ownership before validating or encoding. Any error drops this
    // walk, and an unrelated walk of the same path remains independent.
    let mut listing = match listings.remove(&id) {
        Some(listing)
            if listing.offset == request.offset
                && (listing.root == request.path || listing.path == request.path) =>
        {
            listing
        }
        None if request.offset == 0 => {
            let root = real_path(fs, &request.path).await?;
            let items = sorted(fs, &root).await?.into();
            Listing {
                path: request.path,
                root,
                offset: 0,
                items,
            }
        }
        _ => return Err(INVALID),
    };
    let result = listing.next_page()?;
    if !listing.items.is_empty() {
        listings.insert(id, listing);
    }
    Ok(result)
}

impl Listing {
    fn next_page(&mut self) -> FileResult<Value> {
        let mut page = Page::new();
        while let Some((name, attrs)) = self.items.front() {
            let path = join(&self.root, name)?;
            if !page.push(metadata(&path, attrs, false))? {
                break;
            }
            self.items.pop_front();
        }
        self.offset += page.entries.len() as u64;
        // A transfer may pause for a large file between pages. Free consumed
        // capacity geometrically to avoid copying the entire tail every page.
        if !self.items.is_empty() && self.items.len() <= self.items.capacity() / 2 {
            self.items.shrink_to_fit();
        }
        let mut result = json!({"path":self.root, "truncated":!self.items.is_empty()});
        result["entries"] = Value::Array(page.entries);
        Ok(result)
    }
}

pub(super) async fn search(
    fs: &SftpSession,
    name: &str,
    query: &str,
    mut offset: u64,
) -> FileResult<Value> {
    let root = real_path(fs, name).await?;
    let mut queue = VecDeque::from([root.clone()]);
    let mut page = Page::new();
    let mut truncated = false;
    let filter = query.to_lowercase();
    'visit: while let Some(dir) = queue.pop_front() {
        let items = match sorted(fs, &dir).await {
            Ok(items) => items,
            Err(DENIED | NOT_FOUND) if dir != root => {
                truncated = true;
                continue;
            }
            Err(error) => return Err(error),
        };
        for (name, attrs) in items {
            let path = join(&dir, &name)?;
            if attrs.is_dir() {
                queue.push_back(path.clone());
            }
            if !name.to_lowercase().contains(&filter) {
                continue;
            }
            if offset > 0 {
                offset -= 1;
                continue;
            }
            let mut entry = metadata(&path, &attrs, false);
            entry["relativePath"] = json!(&path[root.trim_end_matches('/').len() + 1..]);
            if !page.push(entry)? {
                truncated = true;
                break 'visit;
            }
        }
    }
    let mut result = json!({"truncated":truncated});
    result["entries"] = Value::Array(page.entries);
    Ok(result)
}

#[test]
fn byte_budget_keeps_the_unconsumed_entry_for_the_next_page() {
    let mut listing = Listing {
        path: ".".into(),
        root: format!("/{}", "a".repeat(3000)),
        offset: 0,
        items: (0..600)
            .map(|n| (n.to_string(), FileAttributes::empty()))
            .collect(),
    };
    let first = listing.next_page().unwrap();
    let count = first["entries"].as_array().unwrap().len();
    assert!((1..600).contains(&count));
    assert_eq!(listing.offset as usize, count);
    assert_eq!(first["truncated"], true);
    let last = listing.next_page().unwrap();
    assert_eq!(last["entries"][0]["name"], count.to_string());
    assert_eq!(listing.offset, 600);
    assert_eq!(last["truncated"], false);
    assert!(listing.items.is_empty());
}
