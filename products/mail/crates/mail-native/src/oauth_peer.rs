//! Peer identity validation for the single-use OAuth loopback listener.
//!
//! RFC 8252 requires desktop apps to catch the browser's OAuth redirect on
//! `127.0.0.1:<ephemeral-port>`. In addition to binding only `127.0.0.1`,
//! requiring cryptographic `state` + PKCE `S256`, and closing after a single
//! request, this module verifies via OS kernel process/socket tables that the
//! connecting loopback socket is owned by a process running under the exact
//! same local user account (UID on macOS, user SID on Windows).

/// Returns `Ok(())` when the TCP loopback peer (`127.0.0.1:peer_port` connected
/// to `127.0.0.1:local_port`) is owned by a process running as the current user.
pub fn verify_same_user(peer_port: u16, local_port: u16) -> Result<(), String> {
  #[cfg(target_os = "macos")]
  {
    // The App Store build runs in Apple's sandbox, which lists no other
    // process. The kernel's table of connections names the user as well.
    verify_macos(peer_port, local_port).or_else(|_| verify_macos_socket_table(peer_port, local_port))
  }
  #[cfg(target_os = "windows")]
  {
    verify_windows(peer_port, local_port)
  }
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  {
    let _ = (peer_port, local_port);
    Ok(())
  }
}

#[cfg(target_os = "macos")]
fn verify_macos(peer_port: u16, local_port: u16) -> Result<(), String> {
  use std::mem::size_of;

  const PROC_ALL_PIDS: u32 = 1;
  const PROC_PIDLISTFDS: libc::c_int = 1;
  const PROC_PIDTBSDINFO: libc::c_int = 3;
  const PROC_PIDFDSOCKETINFO: libc::c_int = 3;
  const PROX_FDTYPE_SOCKET: u32 = 2;

  let my_uid = unsafe { libc::getuid() };
  let my_pid = unsafe { libc::getpid() };

  // Query number of PIDs, allocate with headroom.
  let bytes = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, std::ptr::null_mut(), 0) };
  if bytes <= 0 {
    return Err("could not inspect local processes for OAuth loopback verification".into());
  }
  let mut pids = vec![0i32; (bytes as usize / size_of::<i32>()) + 64];
  let filled = unsafe {
    libc::proc_listpids(
      PROC_ALL_PIDS,
      0,
      pids.as_mut_ptr() as *mut libc::c_void,
      (pids.len() * size_of::<i32>()) as libc::c_int,
    )
  };
  if filled <= 0 {
    return Err("could not list local processes for OAuth loopback verification".into());
  }
  let count = filled as usize / size_of::<i32>();
  let peer_be = peer_port.to_be() as libc::c_int;
  let local_be = local_port.to_be() as libc::c_int;

  // Check our own PID first (covers in-process tests), then every same-UID process.
  let mut ordered = Vec::with_capacity(count);
  ordered.push(my_pid);
  for &pid in &pids[..count] {
    if pid > 0 && pid != my_pid {
      ordered.push(pid);
    }
  }

  // Darwin XNU <sys/proc_info.h> ABI (verified identical on arm64 and x86_64).
  const SOCKET_FDINFO_SIZE: usize = 792;
  const OFF_SOI_FAMILY: usize = 184;
  const OFF_SOI_KIND: usize = 256;
  const OFF_INSI_FPORT: usize = 264;
  const OFF_INSI_LPORT: usize = 268;
  const SOCKINFO_TCP: i32 = 2;

  let read_i32 = |buf: &[u8], off: usize| -> i32 {
    i32::from_ne_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
  };

  for pid in ordered {
    let mut bsd: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let bsd_sz = unsafe {
      libc::proc_pidinfo(
        pid,
        PROC_PIDTBSDINFO,
        0,
        &mut bsd as *mut _ as *mut libc::c_void,
        size_of::<libc::proc_bsdinfo>() as libc::c_int,
      )
    };
    if bsd_sz < size_of::<libc::proc_bsdinfo>() as libc::c_int || bsd.pbi_uid != my_uid {
      continue;
    }

    let fd_bytes = unsafe { libc::proc_pidinfo(pid, PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
    if fd_bytes <= 0 {
      continue;
    }
    let mut fds = vec![
      unsafe { std::mem::zeroed::<libc::proc_fdinfo>() };
      (fd_bytes as usize / size_of::<libc::proc_fdinfo>()) + 16
    ];
    let fd_filled = unsafe {
      libc::proc_pidinfo(
        pid,
        PROC_PIDLISTFDS,
        0,
        fds.as_mut_ptr() as *mut libc::c_void,
        (fds.len() * size_of::<libc::proc_fdinfo>()) as libc::c_int,
      )
    };
    if fd_filled <= 0 {
      continue;
    }
    let fd_count = fd_filled as usize / size_of::<libc::proc_fdinfo>();
    let mut sbuf = [0u8; SOCKET_FDINFO_SIZE];
    for fd in &fds[..fd_count] {
      if fd.proc_fdtype != PROX_FDTYPE_SOCKET {
        continue;
      }
      let s_sz = unsafe {
        libc::proc_pidfdinfo(
          pid,
          fd.proc_fd,
          PROC_PIDFDSOCKETINFO,
          sbuf.as_mut_ptr() as *mut libc::c_void,
          SOCKET_FDINFO_SIZE as libc::c_int,
        )
      };
      if s_sz < SOCKET_FDINFO_SIZE as libc::c_int {
        continue;
      }
      let family = read_i32(&sbuf, OFF_SOI_FAMILY);
      let kind = read_i32(&sbuf, OFF_SOI_KIND);
      if family == libc::AF_INET && kind == SOCKINFO_TCP {
        let fport = read_i32(&sbuf, OFF_INSI_FPORT);
        let lport = read_i32(&sbuf, OFF_INSI_LPORT);
        // Client socket has local port == peer_port and foreign port == local_port.
        if lport == peer_be && fport == local_be {
          return Ok(());
        }
      }
    }
  }

  Err("rejected OAuth loopback connection from unverified process".into())
}

/// The user of the connecting socket, from `net.inet.tcp.pcblist_n`: the
/// table that `netstat` reads. It is a list of records, each with its length
/// and its kind first. A connection is an `xinpcb_n` (its ports) and then an
/// `xsocket_n` (its user), as in XNU's <netinet/in_pcb.h> and
/// <sys/socketvar.h>.
#[cfg(target_os = "macos")]
fn verify_macos_socket_table(peer_port: u16, local_port: u16) -> Result<(), String> {
  let unread = || "could not read the connections for OAuth loopback verification".to_string();
  let name = c"net.inet.tcp.pcblist_n";
  let mut size: libc::size_t = 0;
  // SAFETY: a null buffer asks for the size only.
  if unsafe { libc::sysctlbyname(name.as_ptr(), std::ptr::null_mut(), &mut size, std::ptr::null_mut(), 0) } != 0 {
    return Err(unread());
  }
  // Connections can be made between the two calls.
  size += size / 2 + 4096;
  let mut table = vec![0u8; size];
  // SAFETY: the buffer is `size` bytes long, and the kernel writes no more.
  let read = unsafe {
    libc::sysctlbyname(name.as_ptr(), table.as_mut_ptr() as *mut libc::c_void, &mut size, std::ptr::null_mut(), 0)
  };
  if read != 0 {
    return Err(unread());
  }
  match socket_user(&table[..size.min(table.len())], peer_port, local_port) {
    // SAFETY: getuid cannot fail.
    Some(uid) if uid == unsafe { libc::getuid() } => Ok(()),
    Some(_) => Err("rejected OAuth loopback connection from different user".into()),
    None => Err("rejected OAuth loopback connection from unverified process".into()),
  }
}

/// The user id of the socket on `own_port` that is connected to `far_port`.
#[cfg(target_os = "macos")]
fn socket_user(table: &[u8], own_port: u16, far_port: u16) -> Option<u32> {
  const XSO_SOCKET: u32 = 0x001;
  const XSO_INPCB: u32 = 0x010;
  const OFF_FPORT: usize = 16;
  const OFF_LPORT: usize = 18;
  const OFF_SO_UID: usize = 64;
  let u32_at = |at: usize| Some(u32::from_ne_bytes(table.get(at..at + 4)?.try_into().ok()?));
  // Ports are kept in network order.
  let port_at = |at: usize| Some(u16::from_be_bytes(table.get(at..at + 2)?.try_into().ok()?));
  let next = |at: usize, len: usize| at + len.div_ceil(8) * 8;

  let mut at = next(0, u32_at(0)? as usize);
  let mut ours = false;
  while let (Some(len), Some(kind)) = (u32_at(at), u32_at(at + 4)) {
    // The table ends with a header record, which is 24 bytes.
    if len <= 24 {
      break;
    }
    if kind == XSO_INPCB {
      ours = port_at(at + OFF_LPORT)? == own_port && port_at(at + OFF_FPORT)? == far_port;
    } else if kind == XSO_SOCKET && ours {
      return u32_at(at + OFF_SO_UID);
    }
    at = next(at, len as usize);
  }
  None
}

#[cfg(target_os = "windows")]
fn verify_windows(peer_port: u16, local_port: u16) -> Result<(), String> {
  use std::ffi::c_void;

  const AF_INET: u32 = 2;
  const TCP_TABLE_OWNER_PID_CONNECTIONS: u32 = 4;
  const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
  const TOKEN_QUERY: u32 = 0x0008;
  const TOKEN_USER: u32 = 1;
  const ERROR_INSUFFICIENT_BUFFER: u32 = 122;

  #[repr(C)]
  struct MibTcpRowOwnerPid {
    state: u32,
    local_addr: u32,
    local_port: u32,
    remote_addr: u32,
    remote_port: u32,
    owning_pid: u32,
  }

  #[repr(C)]
  struct SidAndAttributes {
    sid: *mut c_void,
    attributes: u32,
  }

  #[link(name = "iphlpapi")]
  extern "system" {
    fn GetExtendedTcpTable(
      table: *mut c_void,
      size: *mut u32,
      order: i32,
      af: u32,
      class: u32,
      reserved: u32,
    ) -> u32;
  }

  #[link(name = "kernel32")]
  extern "system" {
    fn GetCurrentProcess() -> *mut c_void;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
    fn CloseHandle(handle: *mut c_void) -> i32;
  }

  #[link(name = "advapi32")]
  extern "system" {
    fn OpenProcessToken(process: *mut c_void, access: u32, token: *mut *mut c_void) -> i32;
    fn GetTokenInformation(
      token: *mut c_void,
      class: u32,
      info: *mut c_void,
      len: u32,
      ret_len: *mut u32,
    ) -> i32;
    fn EqualSid(sid1: *mut c_void, sid2: *mut c_void) -> i32;
  }

  fn token_user_buf(process: *mut c_void) -> Option<Vec<u8>> {
    let mut token: *mut c_void = std::ptr::null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
      return None;
    }
    let mut needed: u32 = 0;
    unsafe { GetTokenInformation(token, TOKEN_USER, std::ptr::null_mut(), 0, &mut needed) };
    if needed == 0 {
      unsafe { CloseHandle(token) };
      return None;
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = unsafe {
      GetTokenInformation(token, TOKEN_USER, buf.as_mut_ptr() as *mut c_void, needed, &mut needed)
    };
    unsafe { CloseHandle(token) };
    if ok == 0 { None } else { Some(buf) }
  }

  let mut size: u32 = 0;
  let rc = unsafe {
    GetExtendedTcpTable(
      std::ptr::null_mut(),
      &mut size,
      0,
      AF_INET,
      TCP_TABLE_OWNER_PID_CONNECTIONS,
      0,
    )
  };
  if rc != ERROR_INSUFFICIENT_BUFFER || size < 4 {
    return Err("could not inspect TCP table for OAuth loopback verification".into());
  }
  let mut buf = vec![0u8; size as usize + 64];
  let mut cap = buf.len() as u32;
  let rc = unsafe {
    GetExtendedTcpTable(
      buf.as_mut_ptr() as *mut c_void,
      &mut cap,
      0,
      AF_INET,
      TCP_TABLE_OWNER_PID_CONNECTIONS,
      0,
    )
  };
  if rc != 0 {
    return Err("could not read TCP table for OAuth loopback verification".into());
  }

  let count = u32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
  let loopback = u32::from_ne_bytes([127, 0, 0, 1]);
  let peer_be = u32::from(peer_port.to_be());
  let local_be = u32::from(local_port.to_be());
  let rows_ptr = unsafe { buf.as_ptr().add(4) as *const MibTcpRowOwnerPid };

  let mut peer_pid: Option<u32> = None;
  for i in 0..count {
    let row = unsafe { &*rows_ptr.add(i) };
    if row.local_addr == loopback
      && row.remote_addr == loopback
      && (row.local_port & 0xFFFF) == peer_be
      && (row.remote_port & 0xFFFF) == local_be
    {
      peer_pid = Some(row.owning_pid);
      break;
    }
  }
  let pid = peer_pid.ok_or_else(|| "could not identify OAuth loopback peer process".to_string())?;

  let own_buf = token_user_buf(unsafe { GetCurrentProcess() })
    .ok_or_else(|| "could not read current user SID".to_string())?;
  let peer_proc = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
  if peer_proc.is_null() {
    return Err("rejected OAuth loopback connection from inaccessible process".into());
  }
  let peer_buf = token_user_buf(peer_proc);
  unsafe { CloseHandle(peer_proc) };
  let peer_buf = peer_buf.ok_or_else(|| "rejected OAuth loopback connection from unverified user".to_string())?;

  let own_sid = unsafe { (*(own_buf.as_ptr() as *const SidAndAttributes)).sid };
  let peer_sid = unsafe { (*(peer_buf.as_ptr() as *const SidAndAttributes)).sid };
  if unsafe { EqualSid(own_sid, peer_sid) } != 0 {
    Ok(())
  } else {
    Err("rejected OAuth loopback connection from different user".into())
  }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
  use super::*;
  use std::net::{TcpListener, TcpStream};

  #[test]
  fn the_connection_table_names_the_user_of_a_connection() {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let local = server.local_addr().unwrap().port();
    let browser = TcpStream::connect(("127.0.0.1", local)).unwrap();
    let peer = browser.local_addr().unwrap().port();
    verify_macos_socket_table(peer, local).expect("our own connection");
    let err = verify_macos_socket_table(peer, local.wrapping_add(1)).unwrap_err();
    assert!(err.contains("unverified"), "{err}");
  }

  #[test]
  fn a_table_cut_short_names_nobody() {
    for size in 0..64 {
      assert_eq!(socket_user(&vec![0xffu8; size], 1, 2), None);
      assert_eq!(socket_user(&vec![0u8; size], 1, 2), None);
    }
  }
}
