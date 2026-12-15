import { useEffect, useMemo, useState } from 'react';
import { apiFetch, fmtVnd, fmtTime, fmtDateTime, setToken, getToken, currentMonthKey, todayIsoDate } from './api';
import {
  LayoutDashboard, Users, Clock3, CalendarDays, Wallet, ClipboardList,
  History, Settings, LogOut, Menu, X, RefreshCw, Plus, Check, XCircle,
  Download, QrCode, Utensils, AlertCircle, Search, ChevronRight
} from 'lucide-react';

const NAV = [
  ['overview','Tổng quan',LayoutDashboard],
  ['attendance','Bảng chấm công',Clock3],
  ['employees','Nhân viên',Users],
  ['shifts','Lịch ca làm',CalendarDays],
  ['corrections','Giải trình công',ClipboardList],
  ['payroll','Bảng lương',Wallet],
  ['audit','Lịch sử thay đổi',History],
  ['policies','Quy định tính công',Settings],
];
const money = (n) => fmtVnd(Number(n || 0));
const typeName = (t) => t === 'monthly_agreed' ? 'Lương tháng' : 'Part-time';
const statusName = (s) => ({working:'Đang làm',completed:'Hoàn thành',needs_review:'Cần rà soát',pending:'Chờ duyệt',approved:'Đã duyệt',rejected:'Từ chối',confirmed:'Đã xác nhận',disputed:'Có khiếu nại',scheduled:'Đã xếp ca',open:'Ca trống'})[s] || s || '—';

function Button({children,variant='primary',...props}) { return <button className={'btn '+variant} {...props}>{children}</button>; }
function Field({label,children}) { return <label className="field"><span>{label}</span>{children}</label>; }
function Stat({label,value,sub,icon:Icon}) { return <div className="stat"><div className="stat-top"><span>{label}</span><Icon size={18}/></div><strong>{value}</strong><small>{sub}</small></div>; }
function Empty({text='Chưa có dữ liệu'}) { return <div className="empty">{text}</div>; }

export default function App() {
  const [user,setUser]=useState(null), [page,setPage]=useState('overview'), [mobile,setMobile]=useState(false);
  const [loading,setLoading]=useState(false), [error,setError]=useState(''), [notice,setNotice]=useState('');
  const [login,setLogin]=useState({code:'',pin:''});
  const [month,setMonth]=useState(currentMonthKey()), [date,setDate]=useState(todayIsoDate());
  const [users,setUsers]=useState([]), [attendance,setAttendance]=useState([]), [shifts,setShifts]=useState([]);
  const [corrections,setCorrections]=useState([]), [payroll,setPayroll]=useState([]), [logs,setLogs]=useState([]), [policies,setPolicies]=useState([]);
  const [templates,setTemplates]=useState([]), [search,setSearch]=useState('');
  const [employeeForm,setEmployeeForm]=useState({code:'',full_name:'',role:'staff',employment_type:'parttime_hourly',position:'',pin:'',monthly_salary:0,agreed_days_per_month:26,hourly_rate:28000,meal_allowance_per_shift:25000});
  const [shiftForm,setShiftForm]=useState({shift_date:todayIsoDate(),template_id:'',user_id:'',title:'',start_time:'06:00',end_time:'14:00',break_minutes:0,multiplier:1,notes:''});

  const call=async(path,options)=>apiFetch(path,options);
  const refresh=async()=>{
    if(!getToken()) return;
    setLoading(true); setError('');
    try {
      const [me,u,a,s,c,p,l,pol,t]=await Promise.all([
        call('/auth/me'),call('/users'),call('/attendance?month='+month),call('/shifts'),call('/corrections'),
        call('/payroll/summary?month='+month),call('/audit-logs'),call('/policies'),call('/shift-templates')
      ]);
      setUser(me.user);setUsers(u);setAttendance(a);setShifts(s);setCorrections(c);setPayroll(p);setLogs(l);setPolicies(pol);setTemplates(t);
    } catch(e) { setError(e.message); if(e.message.includes('đăng nhập')) {setToken('');setUser(null);} }
    finally {setLoading(false);}
  };
  useEffect(()=>{ if(getToken()) refresh(); },[]);
  useEffect(()=>{ if(user) refresh(); },[month]);
  const run=async(fn,success)=>{
    setError('');setNotice('');
    try { await fn(); setNotice(success || 'Đã cập nhật dữ liệu.'); await refresh(); }
    catch(e){setError(e.message);}
  };
  const loginSubmit=async(e)=>{
    e.preventDefault();setLoading(true);setError('');
    try {const r=await call('/auth/login',{method:'POST',body:JSON.stringify(login)});setToken(r.token);setUser(r.user);setLogin({code:'',pin:''});}
    catch(e){setError(e.message);}finally{setLoading(false);}
  };
  const logout=()=>{setToken('');setUser(null);setPage('overview');};
  const visibleUsers=useMemo(()=>users.filter(u=>(u.full_name+' '+u.code+' '+u.position).toLowerCase().includes(search.toLowerCase())),[users,search]);
  const completed=attendance.filter(a=>a.status==='completed');
  const working=attendance.filter(a=>a.status==='working');
  const pending=corrections.filter(c=>c.status==='pending');
  const isManager=user?.role==='manager';

  if(!user) return <main className="login-wrap"><form className="login-card" onSubmit={loginSubmit}>
    <div className="brand-mark"><Utensils size={26}/></div><p className="eyebrow">CANTEEN WORKSPACE</p>
    <h1>Quản lý căn tin</h1><p className="muted">Chấm công minh bạch · Quản lý ca · Đối soát lương</p>
    {error&&<div className="alert error">{error}</div>}
    <Field label="Mã nhân viên"><input autoFocus value={login.code} onChange={e=>setLogin({...login,code:e.target.value})} placeholder="Ví dụ: NV001" required/></Field>
    <Field label="Mã PIN"><input type="password" inputMode="numeric" value={login.pin} onChange={e=>setLogin({...login,pin:e.target.value})} placeholder="Nhập mã PIN" required/></Field>
    <Button disabled={loading} type="submit">{loading?'Đang đăng nhập…':'Đăng nhập'}</Button>
    <small className="muted center">Liên hệ quản lý nếu bạn chưa được cấp tài khoản.</small>
  </form></main>;

  const title=NAV.find(n=>n[0]===page)?.[1] || 'Quản lý căn tin';
  const exportCsv=async()=>{try{const csv=await call('/payroll/export?month='+month);const blob=new Blob([csv],{type:'text/csv;charset=utf-8;'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='bang-cong-cantin-'+month+'.csv';a.click();URL.revokeObjectURL(url);}catch(e){setError(e.message);}};
  const addEmployee=async(e)=>{e.preventDefault();await run(()=>call('/users',{method:'POST',body:JSON.stringify(employeeForm)}),'Đã thêm nhân viên.');setEmployeeForm({code:'',full_name:'',role:'staff',employment_type:'parttime_hourly',position:'',pin:'',monthly_salary:0,agreed_days_per_month:26,hourly_rate:28000,meal_allowance_per_shift:25000});};
  const addShift=async(e)=>{e.preventDefault();await run(()=>call('/shifts',{method:'POST',body:JSON.stringify({...shiftForm,template_id:shiftForm.template_id||null,user_id:shiftForm.user_id||null})}),'Đã tạo ca làm.');};

  return <div className="app-shell">
    <aside className={'sidebar '+(mobile?'show':'')}>
      <div className="side-brand"><div className="brand-mark"><Utensils size={20}/></div><div><b>Canteen HR</b><small>Hospital operations</small></div><button className="icon-btn close-mobile" onClick={()=>setMobile(false)}><X/></button></div>
      <div className="side-label">KHÔNG GIAN LÀM VIỆC</div>
      <nav>{NAV.filter(n=>isManager||!['employees','shifts','policies'].includes(n[0])).map(([id,label,Icon])=><button key={id} className={'nav-link '+(page===id?'active':'')} onClick={()=>{setPage(id);setMobile(false);}}><Icon size={18}/><span>{label}</span>{id==='corrections'&&pending.length>0&&<em>{pending.length}</em>}</button>)}</nav>
      <div className="side-bottom"><div className="profile"><div className="avatar">{user.full_name?.slice(0,1)}</div><div><b>{user.full_name}</b><small>{isManager?'Quản lý':'Nhân viên'} · {user.code}</small></div></div><button className="nav-link logout" onClick={logout}><LogOut size={18}/>Đăng xuất</button></div>
    </aside>
    <main className="main-area">
      <header className="topbar"><button className="icon-btn mobile-menu" onClick={()=>setMobile(true)}><Menu/></button><div><p className="eyebrow">CĂN TIN BỆNH VIỆN</p><h2>{title}</h2></div><div className="top-actions"><span className="live-dot">● Đang hoạt động</span><button className="icon-btn" title="Làm mới" onClick={refresh}><RefreshCw size={18}/></button><div className="avatar">{user.full_name?.slice(0,1)}</div></div></header>
      <div className="content">
        {error&&<div className="alert error"><AlertCircle size={17}/>{error}<button onClick={()=>setError('')}>×</button></div>}
        {notice&&<div className="alert success"><Check size={17}/>{notice}<button onClick={()=>setNotice('')}>×</button></div>}
        {loading&&<div className="loading-line"/>}
        {page==='overview'&&<section>
          <div className="welcome"><div><p className="eyebrow">TỔNG QUAN VẬN HÀNH</p><h1>Xin chào, {user.full_name?.split(' ').slice(-1)[0]} 👋</h1><p>Theo dõi nhân sự, ca làm và công lương trong một nơi.</p></div><Field label="Kỳ xem"><input type="month" value={month} onChange={e=>setMonth(e.target.value)}/></Field></div>
          <div className="stats-grid"><Stat label="Nhân sự đang hoạt động" value={users.length} sub="Tất cả loại hợp đồng" icon={Users}/><Stat label="Đang trong ca" value={working.length} sub="Theo dữ liệu chấm công" icon={Clock3}/><Stat label="Ca đã hoàn thành" value={completed.length} sub="Trong kỳ đang chọn" icon={Check}/><Stat label="Đơn chờ xử lý" value={pending.length} sub="Cần quản lý xem xét" icon={ClipboardList}/></div>
          <div className="grid-two"><div className="panel"><div className="panel-head"><div><h3>Nhân viên đang làm</h3><p>Trạng thái check-in hiện tại</p></div><button className="text-btn" onClick={()=>setPage('attendance')}>Xem bảng công <ChevronRight size={15}/></button></div>
            {working.length?<div className="table-wrap"><table><thead><tr><th>Nhân viên</th><th>Vị trí</th><th>Vào ca</th><th>Trạng thái</th></tr></thead><tbody>{working.map(a=><tr key={a.id}><td><b>{a.full_name}</b><small>{a.code}</small></td><td>{a.position}</td><td>{fmtTime(a.check_in_at)}</td><td><span className="pill green">Đang làm</span></td></tr>)}</tbody></table></div>:<Empty text="Hiện chưa có nhân viên check-in."/>}
          </div><div className="panel"><div className="panel-head"><div><h3>Đơn cần giải quyết</h3><p>Yêu cầu bổ sung hoặc điều chỉnh công</p></div><span className="count">{pending.length}</span></div>
            {pending.length?<div className="simple-list">{pending.slice(0,5).map(c=><div className="list-row" key={c.id}><div><b>{c.full_name||'Nhân viên'}</b><small>{c.work_date} · {c.reason}</small></div><span className="pill amber">Chờ duyệt</span></div>)}</div>:<Empty text="Không có đơn chờ duyệt."/>}
          </div></div>
        </section>}
        {page==='attendance'&&<section><div className="section-tools"><div><h1>Bảng chấm công</h1><p>Xem giờ vào/ra và công thức tính của từng nhân viên.</p></div><div className="tool-row"><input type="month" value={month} onChange={e=>setMonth(e.target.value)}/>{isManager&&<Button onClick={exportCsv}><Download size={16}/> Xuất CSV</Button>}</div></div>
          <div className="panel"><div className="table-wrap"><table><thead><tr><th>Ngày</th><th>Nhân viên</th><th>Hình thức</th><th>Giờ vào</th><th>Giờ ra</th><th>Giờ tính công</th><th>Công ngày</th><th>Tiền tạm tính</th><th>Trạng thái</th></tr></thead><tbody>{attendance.map(a=><tr key={a.id}><td>{a.work_date}</td><td><b>{a.full_name}</b><small>{a.code}</small></td><td>{typeName(a.employment_type)}</td><td>{fmtTime(a.check_in_at)}</td><td>{fmtTime(a.check_out_at)}</td><td>{(Number(a.payable_minutes||0)/60).toFixed(2)}h</td><td>{Number(a.day_credit||0).toFixed(1)}</td><td>{money(Number(a.estimated_pay||0)+Number(a.meal_allowance||0))}</td><td><span className={'pill '+(a.status==='working'?'green':'neutral')}>{statusName(a.status)}</span></td></tr>)}</tbody></table></div>{!attendance.length&&<Empty/>}</div>
        </section>}
        {page==='employees'&&isManager&&<section><div className="section-tools"><div><h1>Quản lý nhân viên</h1><p>Thiết lập loại lương, mức lương và thông tin tài khoản.</p></div><input placeholder="Tìm tên, mã hoặc vị trí…" value={search} onChange={e=>setSearch(e.target.value)}/></div>
          <div className="grid-two employee-layout"><div className="panel"><h3>Danh sách nhân viên ({visibleUsers.length})</h3><div className="table-wrap"><table><thead><tr><th>Nhân viên</th><th>Loại lương</th><th>Định mức</th><th>Trạng thái</th></tr></thead><tbody>{visibleUsers.map(u=><tr key={u.id}><td><b>{u.full_name}</b><small>{u.code} · {u.position}</small></td><td>{typeName(u.employment_type)}</td><td>{u.employment_type==='monthly_agreed'?money(u.monthly_salary)+'/tháng':money(u.hourly_rate)+'/giờ'}</td><td><span className="pill green">Hoạt động</span></td></tr>)}</tbody></table></div></div>
          <form className="panel form-panel" onSubmit={addEmployee}><h3>Thêm nhân viên</h3><Field label="Mã nhân viên"><input value={employeeForm.code} onChange={e=>setEmployeeForm({...employeeForm,code:e.target.value})} required/></Field><Field label="Họ và tên"><input value={employeeForm.full_name} onChange={e=>setEmployeeForm({...employeeForm,full_name:e.target.value})} required/></Field><Field label="Chức vụ"><input value={employeeForm.position} onChange={e=>setEmployeeForm({...employeeForm,position:e.target.value})} required/></Field><Field label="Hình thức lương"><select value={employeeForm.employment_type} onChange={e=>setEmployeeForm({...employeeForm,employment_type:e.target.value})}><option value="monthly_agreed">Lương tháng theo ngày thỏa thuận</option><option value="parttime_hourly">Part-time theo giờ</option></select></Field>{employeeForm.employment_type==='monthly_agreed'?<><Field label="Lương tháng (VNĐ)"><input type="number" min="0" value={employeeForm.monthly_salary} onChange={e=>setEmployeeForm({...employeeForm,monthly_salary:Number(e.target.value)})}/></Field><Field label="Số ngày thỏa thuận/tháng"><input type="number" min="1" value={employeeForm.agreed_days_per_month} onChange={e=>setEmployeeForm({...employeeForm,agreed_days_per_month:Number(e.target.value)})}/></Field></>:<Field label="Mức tiền/giờ (VNĐ)"><input type="number" min="0" value={employeeForm.hourly_rate} onChange={e=>setEmployeeForm({...employeeForm,hourly_rate:Number(e.target.value)})}/></Field>}<Field label="PIN đăng nhập"><input minLength="4" value={employeeForm.pin} onChange={e=>setEmployeeForm({...employeeForm,pin:e.target.value})} placeholder="Tự đặt PIN" required/></Field><Button type="submit"><Plus size={16}/> Thêm nhân viên</Button></form></div>
        </section>}
        {page==='shifts'&&isManager&&<section><div className="section-tools"><div><h1>Lịch ca làm việc</h1><p>Phân ca, đăng ca trống và theo dõi lịch nhân viên.</p></div><Field label="Ngày"><input type="date" value={date} onChange={e=>setDate(e.target.value)}/></Field></div>
          <div className="grid-two"><form className="panel form-panel" onSubmit={addShift}><h3>Tạo ca làm mới</h3><Field label="Ngày làm"><input type="date" value={shiftForm.shift_date} onChange={e=>setShiftForm({...shiftForm,shift_date:e.target.value})} required/></Field><Field label="Mẫu ca"><select value={shiftForm.template_id} onChange={e=>{const t=templates.find(x=>String(x.id)===e.target.value);setShiftForm({...shiftForm,template_id:e.target.value,title:t?.name||shiftForm.title,start_time:t?.start_time||shiftForm.start_time,end_time:t?.end_time||shiftForm.end_time,break_minutes:t?.break_minutes||0,multiplier:t?.multiplier||1});}}><option value="">Tự nhập ca</option>{templates.map(t=><option value={t.id} key={t.id}>{t.name}</option>)}</select></Field><Field label="Tên ca"><input value={shiftForm.title} onChange={e=>setShiftForm({...shiftForm,title:e.target.value})} required/></Field><Field label="Nhân viên"><select value={shiftForm.user_id} onChange={e=>setShiftForm({...shiftForm,user_id:e.target.value})}><option value="">Đăng ca trống</option>{users.filter(u=>u.role==='staff').map(u=><option value={u.id} key={u.id}>{u.full_name} · {typeName(u.employment_type)}</option>)}</select></Field><div className="form-grid"><Field label="Bắt đầu"><input type="time" value={shiftForm.start_time} onChange={e=>setShiftForm({...shiftForm,start_time:e.target.value})}/></Field><Field label="Kết thúc"><input type="time" value={shiftForm.end_time} onChange={e=>setShiftForm({...shiftForm,end_time:e.target.value})}/></Field></div><div className="form-grid"><Field label="Nghỉ (phút)"><input type="number" min="0" value={shiftForm.break_minutes} onChange={e=>setShiftForm({...shiftForm,break_minutes:Number(e.target.value)})}/></Field><Field label="Hệ số ca"><input type="number" min="0.1" step="0.1" value={shiftForm.multiplier} onChange={e=>setShiftForm({...shiftForm,multiplier:Number(e.target.value)})}/></Field></div><Button type="submit"><Plus size={16}/> Lưu ca làm</Button></form>
          <div className="panel"><h3>Lịch đã phân</h3><div className="simple-list">{shifts.filter(s=>s.shift_date===date).map(s=><div className="list-row" key={s.id}><div><b>{s.title}</b><small>{s.start_time}–{s.end_time} · {s.user_name||'Chưa có người nhận'}</small></div><span className={'pill '+(s.status==='open'?'amber':'green')}>{statusName(s.status)}</span></div>)}</div></div></div>
        </section>}
        {page==='corrections'&&<section><div className="section-tools"><div><h1>Giải trình chấm công</h1><p>{isManager?'Duyệt hoặc từ chối yêu cầu của nhân viên.':'Gửi yêu cầu bổ sung công nếu quên chấm công.'}</p></div></div>
          {!isManager&&<CorrectionForm onSubmit={data=>run(()=>call('/corrections',{method:'POST',body:JSON.stringify(data)}),'Đã gửi yêu cầu giải trình.')} />}
          <div className="panel"><div className="table-wrap"><table><thead><tr><th>Ngày</th><th>Nhân viên</th><th>Loại yêu cầu</th><th>Lý do</th><th>Trạng thái</th>{isManager&&<th>Thao tác</th>}</tr></thead><tbody>{corrections.map(c=><tr key={c.id}><td>{c.work_date}</td><td>{c.full_name||user.full_name}</td><td>{c.request_type}</td><td>{c.reason}<small>{c.review_note}</small></td><td><span className="pill neutral">{statusName(c.status)}</span></td>{isManager&&<td>{c.status==='pending'&&<div className="actions"><Button size="sm" onClick={()=>{const note=prompt('Ghi chú duyệt (không bắt buộc):')??'';run(()=>call('/corrections/'+c.id+'/review',{method:'POST',body:JSON.stringify({decision:'approved',review_note:note})}),'Đã duyệt đơn.');}}><Check size={14}/> Duyệt</Button><Button variant="danger" onClick={()=>{const note=prompt('Nhập lý do từ chối:');if(note?.trim())run(()=>call('/corrections/'+c.id+'/review',{method:'POST',body:JSON.stringify({decision:'rejected',review_note:note})}),'Đã từ chối đơn.');}}><XCircle size={14}/> Từ chối</Button></div>}</td>}</tr>)}</tbody></table></div>{!corrections.length&&<Empty/>}</div>
        </section>}
        {page==='payroll'&&<section><div className="section-tools"><div><h1>Bảng lương & chốt công</h1><p>Đối soát riêng lương tháng theo ngày thỏa thuận và part-time theo giờ.</p></div><div className="tool-row"><input type="month" value={month} onChange={e=>setMonth(e.target.value)}/>{isManager&&<Button onClick={exportCsv}><Download size={16}/> Xuất CSV</Button>}</div></div>
          <div className="panel"><div className="table-wrap"><table><thead><tr><th>Nhân viên</th><th>Hình thức</th><th>Ngày công</th><th>Giờ tính lương</th><th>Phụ cấp</th><th>Tạm tính</th><th>Xác nhận</th><th>Chốt sổ</th></tr></thead><tbody>{payroll.map(r=><tr key={r.user.id}><td><b>{r.user.full_name}</b><small>{r.user.code}</small></td><td>{typeName(r.user.employment_type)}</td><td>{r.user.employment_type==='monthly_agreed'?r.total_day_credit+'/'+r.user.agreed_days_per_month:'—'}</td><td>{r.total_hours}h</td><td>{money(r.total_meal_allowance)}</td><td><b>{money(r.total_pay)}</b><small>{r.formula_summary}</small></td><td><span className="pill neutral">{statusName(r.signoff?.employee_status)}</span></td><td>{isManager?<Button variant={r.signoff?.manager_locked?'secondary':'primary'} onClick={()=>run(()=>call('/signoffs/lock',{method:'POST',body:JSON.stringify({userId:r.user.id,month,locked:!r.signoff?.manager_locked})}),r.signoff?.manager_locked?'Đã mở khóa kỳ công.':'Đã khóa kỳ công.')}>{r.signoff?.manager_locked?'Mở khóa':'Khóa sổ'}</Button>:<div className="actions"><Button onClick={()=>run(()=>call('/signoffs/employee',{method:'POST',body:JSON.stringify({month,status:'confirmed'})}),'Đã xác nhận bảng công.')}>Xác nhận</Button><Button variant="danger" onClick={()=>{const note=prompt('Bạn cần đối soát nội dung nào?');if(note?.trim())run(()=>call('/signoffs/employee',{method:'POST',body:JSON.stringify({month,status:'disputed',note})}),'Đã gửi khiếu nại.');}}>Báo sai</Button></div>}</td></tr>)}</tbody></table></div>{!payroll.length&&<Empty/>}</div>
        </section>}
        {page==='audit'&&<section><div className="section-tools"><div><h1>Nhật ký thay đổi</h1><p>Lưu lại ai đã thao tác, nội dung thay đổi và lý do.</p></div></div><div className="panel"><div className="simple-list">{logs.map(l=><div className="audit-row" key={l.id}><div className="audit-dot"/><div><b>{l.action}</b><p>{l.actor_name} · {fmtDateTime(l.created_at)}</p><small>{l.reason}</small>{(l.old_value||l.new_value)&&<details><summary>Xem giá trị trước và sau</summary><pre>{JSON.stringify({old:l.old_value,new:l.new_value},null,2)}</pre></details>}</div></div>)}</div>{!logs.length&&<Empty/>}</div></section>}
        {page==='policies'&&isManager&&<section><div className="section-tools"><div><h1>Quy định tính công</h1><p>Mọi thay đổi quy tắc phải có lý do và được ghi vào nhật ký.</p></div></div><div className="policy-grid">{policies.map(p=><PolicyCard key={p.key} policy={p} onSave={(value,reason)=>run(()=>call('/policies/'+p.key,{method:'PUT',body:JSON.stringify({value,reason})}),'Đã cập nhật quy định.')}/>)}</div></section>}
      </div>
    </main>
  </div>;
}

function CorrectionForm({onSubmit}) {
 const [form,setForm]=useState({work_date:todayIsoDate(),request_type:'forgot_checkin',requested_check_in:'',requested_check_out:'',reason:'',evidence_note:''});
 return <form className="panel correction-form" onSubmit={e=>{e.preventDefault();onSubmit(form);}}><h3>Tạo yêu cầu bổ sung công</h3><div className="form-grid"><Field label="Ngày công"><input type="date" value={form.work_date} onChange={e=>setForm({...form,work_date:e.target.value})}/></Field><Field label="Loại yêu cầu"><select value={form.request_type} onChange={e=>setForm({...form,request_type:e.target.value})}><option value="forgot_checkin">Quên check-in</option><option value="forgot_checkout">Quên check-out</option><option value="time_dispute">Sai giờ công</option><option value="leave_agreed_day">Nghỉ ngày thỏa thuận</option></select></Field></div><div className="form-grid"><Field label="Giờ vào đề nghị"><input type="datetime-local" value={form.requested_check_in} onChange={e=>setForm({...form,requested_check_in:e.target.value})}/></Field><Field label="Giờ ra đề nghị"><input type="datetime-local" value={form.requested_check_out} onChange={e=>setForm({...form,requested_check_out:e.target.value})}/></Field></div><Field label="Lý do"><textarea value={form.reason} onChange={e=>setForm({...form,reason:e.target.value})} required placeholder="Mô tả sự việc…"/></Field><Field label="Bằng chứng / ghi chú"><textarea value={form.evidence_note} onChange={e=>setForm({...form,evidence_note:e.target.value})} placeholder="Người xác nhận, lịch làm, ghi chú…"/></Field><Button type="submit">Gửi yêu cầu</Button></form>;
}
function PolicyCard({policy,onSave}) {
 const [value,setValue]=useState(policy.value),[reason,setReason]=useState('');
 return <form className="panel policy-card" onSubmit={e=>{e.preventDefault();if(reason.trim())onSave(value,reason);}}><b>{policy.label}</b><p>{policy.description}</p><div className="form-grid"><input value={value} onChange={e=>setValue(e.target.value)}/><Button type="submit">Lưu</Button></div><input value={reason} onChange={e=>setReason(e.target.value)} placeholder="Lý do thay đổi (bắt buộc)" required/></form>;
}
