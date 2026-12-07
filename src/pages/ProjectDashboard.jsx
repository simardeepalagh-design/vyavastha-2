import { useState, useEffect, useCallback, useContext } from 'react';
import { useNavigate } from 'react-router-dom';
import { 
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer,
  LineChart, Line, Legend
} from 'recharts';
import { 
  Package, TrendingUp, AlertTriangle, 
  Search, ArrowUpDown, Check, X, Edit2, Trash2,
  Download, Plus, BarChart3, HelpCircle, Bell,
  ShieldCheck, FileText, Image as ImageIcon, UploadCloud,
  ChevronRight, Calendar, Sliders, PencilLine
} from 'lucide-react';
import { stockMovementData } from '../data';
import { supabase } from '../supabase';
import { getStockStatus, isLowStock } from '../services/stockStatus';
import { ProjectContext } from '../context/ProjectContext';

async function notifyLowStockEmail(productId, projectId, qty, threshold) {
  if (!isLowStock(qty, threshold)) return;
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const response = await fetch('/api/send-low-stock-email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionData.session?.access_token || ''}`
      },
      body: JSON.stringify({ productId, projectId })
    });
    if (!response.ok) console.error('Low-stock email request failed:', await response.text());
  } catch (emailError) {
    console.error('Low-stock email request failed:', emailError);
  }
}

export default function ProjectDashboard({ user }) {
  const navigate = useNavigate();
  const { currentProject } = useContext(ProjectContext);
  const [activeTab, setActiveTab] = useState('dashboard'); // 'dashboard' | 'inventory' | 'reports'
  const [editingProductId, setEditingProductId] = useState(null);
  const [editingQtyVal, setEditingQtyVal] = useState('');
  const [editingThresholdVal, setEditingThresholdVal] = useState('');
  const [editingUnitVal, setEditingUnitVal] = useState('');
  const [isSavingRow, setIsSavingRow] = useState(false);
  const [isDeletingProductId, setIsDeletingProductId] = useState(null);
  const [thresholdModalItem, setThresholdModalItem] = useState(null);
  const [newThresholdInput, setNewThresholdInput] = useState('');
  const [isSavingThreshold, setIsSavingThreshold] = useState(false);
  const [renamingProduct, setRenamingProduct] = useState(null);
  const [newProductName, setNewProductName] = useState('');
  const [isRenamingProduct, setIsRenamingProduct] = useState(false);
  const [renameMessage, setRenameMessage] = useState('');
  const [renameRefreshWarning, setRenameRefreshWarning] = useState('');
  const [renameError, setRenameError] = useState('');
  const [renameConflictMatches, setRenameConflictMatches] = useState([]);
  const [renameConfirmationOpen, setRenameConfirmationOpen] = useState(false);

  const handleRequestRenameConfirmation = () => {
    const normalizedName = newProductName.trim().replace(/\s+/g, ' ');
    if (!normalizedName) {
      setRenameError('Enter a product name.');
      return;
    }
    setNewProductName(normalizedName);
    setRenameError('');
    setRenameConfirmationOpen(true);
  };

  const handleRenameProduct = async () => {
    if (!renamingProduct || !currentProject?.id || isRenamingProduct) return;
    const normalizedName = newProductName.trim().replace(/\s+/g, ' ');
    if (!normalizedName) {
      setRenameError('Enter a product name.');
      return;
    }

    setRenameError('');
    setRenameMessage('');
    setRenameRefreshWarning('');
    setRenameConflictMatches([]);
    setIsRenamingProduct(true);
    try {
      const { error } = await supabase.rpc('rename_product', {
        p_product_id: renamingProduct.id,
        p_new_name: normalizedName
      });
      if (error) throw error;
    } catch (err) {
      console.error('Product rename failed:', err);
      const message = err.message || 'Please try again.';
      if (err.code === '42883' || err.code === 'PGRST202') {
        setRenameError('Product renaming is unavailable until the required Supabase rename function migration is applied.');
      } else if (err.code === '42P01' || err.code === 'PGRST205') {
        setRenameError('Product alias support is unavailable until the product_aliases migration is applied.');
      } else if (/42501|permission/i.test(`${err.code || ''} ${message}`)) {
        setRenameError("You don't have permission to rename products in this project.");
      } else if (/23505|already|conflict|duplicate/i.test(`${err.code || ''} ${message}`)) {
        const requestedName = normalizedName.toLowerCase();
        let productsResult;
        let aliasesResult;
        try {
          [productsResult, aliasesResult] = await Promise.all([
            supabase.from('products').select('id, name').eq('project_id', currentProject.id),
            supabase.from('product_aliases').select('product_id, alias').eq('project_id', currentProject.id)
          ]);
        } catch (lookupError) {
          console.error('Could not inspect rename conflict:', lookupError);
          setRenameError('The name conflicts with an existing product or alias in this project.');
          setIsRenamingProduct(false);
          return;
        }
        if (productsResult.error || aliasesResult.error) {
          setRenameError('The name conflicts with an existing product or alias in this project.');
          setIsRenamingProduct(false);
          return;
        }
        const productMatches = (productsResult.data || []).filter((product) =>
          product.name.trim().replace(/\s+/g, ' ').toLowerCase() === requestedName
        );
        const aliasProductIds = (aliasesResult.data || [])
          .filter((alias) => alias.alias.trim().replace(/\s+/g, ' ').toLowerCase() === requestedName)
          .map((alias) => alias.product_id);
        const matchingIds = new Set([...productMatches.map((product) => product.id), ...aliasProductIds]);
        const conflictMatches = (productsResult.data || []).filter((product) => matchingIds.has(product.id));
        setRenameConflictMatches(conflictMatches);
        setRenameError(productMatches.length
          ? 'A product with this name already exists in this project.'
          : aliasProductIds.length
            ? 'This name is already linked to another product as an alias.'
            : 'That name conflicts with a product or alias in this project.');
      } else {
        setRenameError('This product could not be renamed. Please try again.');
      }
      setIsRenamingProduct(false);
      return;
    }

    setRenameMessage(`Renamed to “${normalizedName}”.`);
    setRenamingProduct(null);
    setRenameConfirmationOpen(false);
    setNewProductName('');
    try {
      const refreshed = await fetchDashboardData(true);
      if (!refreshed) {
        setRenameRefreshWarning('The product was renamed successfully, but the inventory list could not be refreshed. Reload the dashboard to see the updated name.');
      }
    } catch (refreshError) {
      console.error('Dashboard refresh after product rename failed:', refreshError);
      setRenameRefreshWarning('The product was renamed successfully, but the inventory list could not be refreshed. Reload the dashboard to see the updated name.');
    } finally {
      setIsRenamingProduct(false);
    }
  };

  const handleStartEditRow = (item) => {
    setEditingProductId(item.id);
    setEditingQtyVal(item.qty !== undefined && item.qty !== null ? String(item.qty) : '0');
    setEditingThresholdVal(item.threshold !== undefined && item.threshold !== null ? String(item.threshold) : '');
    setEditingUnitVal(item.unit || 'pcs');
  };

  const handleCancelEditRow = () => {
    setEditingProductId(null);
    setEditingQtyVal('');
    setEditingThresholdVal('');
    setEditingUnitVal('');
  };

  const handleSaveRow = async (productId) => {
    if (isSavingRow) return;
    setIsSavingRow(true);

    try {
      const qtyToSave = editingQtyVal.trim() === '' ? 0 : Number(editingQtyVal);
      const thresholdToSave = editingThresholdVal.trim() === '' ? null : Number(editingThresholdVal);

      // 1. Update stock table
      const { error: stockErr } = await supabase
        .from('stock')
        .update({
          current_qty: qtyToSave,
          threshold: thresholdToSave,
          ...(!isLowStock(qtyToSave, thresholdToSave) ? { low_stock_alerted: false } : {}),
          last_updated: new Date().toISOString()
        })
        .eq('product_id', productId)
        .eq('project_id', currentProject.id);

      if (stockErr) throw stockErr;

      await notifyLowStockEmail(productId, currentProject.id, qtyToSave, thresholdToSave);

      // 2. Update products table for unit if provided
      if (editingUnitVal.trim()) {
        const { error: prodErr } = await supabase
          .from('products')
          .update({
            unit: editingUnitVal.trim()
          })
          .eq('id', productId);

        if (prodErr) console.error('Failed updating product unit:', prodErr);
      }

      setEditingProductId(null);
      await fetchDashboardData();
    } catch (err) {
      console.error('Error saving inventory row:', err);
      alert(`Failed to save changes: ${err.message || 'Unknown error'}`);
    } finally {
      setIsSavingRow(false);
    }
  };

  const handleOpenThresholdModal = (item) => {
    setThresholdModalItem(item);
    setNewThresholdInput(
      item.threshold !== null && item.threshold !== undefined ? String(item.threshold) : '10'
    );
  };

  const handleCloseThresholdModal = () => {
    setThresholdModalItem(null);
    setNewThresholdInput('');
  };

  const handleSaveThreshold = async () => {
    if (!thresholdModalItem || !currentProject?.id) return;
    if (isSavingThreshold) return;
    setIsSavingThreshold(true);

    try {
      const val = newThresholdInput.trim() === '' ? 10 : Math.max(0, parseInt(newThresholdInput, 10) || 0);

      const { error: stockErr } = await supabase
        .from('stock')
        .update({
          threshold: val,
          ...(!isLowStock(thresholdModalItem.qty, val) ? { low_stock_alerted: false } : {}),
          last_updated: new Date().toISOString()
        })
        .eq('product_id', thresholdModalItem.id)
        .eq('project_id', currentProject.id);

      if (stockErr) throw stockErr;

      await notifyLowStockEmail(thresholdModalItem.id, currentProject.id, thresholdModalItem.qty, val);

      // Handle alerts based on new threshold
      if (isLowStock(thresholdModalItem.qty, val)) {
        const { data: existingAlert } = await supabase
          .from('alerts')
          .select('id')
          .eq('product_id', thresholdModalItem.id)
          .eq('project_id', currentProject.id)
          .eq('status', 'active')
          .maybeSingle();

        if (!existingAlert) {
          await supabase.from('alerts').insert({
            product_id: thresholdModalItem.id,
            project_id: currentProject.id,
            type: 'low_stock',
            status: 'active',
            message: `Low stock alert: "${thresholdModalItem.name}" has ${thresholdModalItem.qty} units left (threshold is ${val}).`,
            triggered_at: new Date().toISOString()
          });
        }
      } else {
        await supabase
          .from('alerts')
          .update({ status: 'dismissed' })
          .eq('product_id', thresholdModalItem.id)
          .eq('project_id', currentProject.id)
          .eq('status', 'active');
      }

      setThresholdModalItem(null);
      await fetchDashboardData();
    } catch (err) {
      console.error('Failed to update threshold:', err);
      alert(`Failed to save threshold: ${err.message || 'Unknown error'}`);
    } finally {
      setIsSavingThreshold(false);
    }
  };

  const handleDeleteRow = async (item) => {
    if (!currentProject?.id || !item?.id) return;
    if (isDeletingProductId) return;

    const confirmed = window.confirm(
      `Delete "${item.name}"? This will remove it from inventory permanently.`
    );
    if (!confirmed) return;

    setIsDeletingProductId(item.id);

    try {
      // Clean up active alerts for this product & project
      await supabase
        .from('alerts')
        .delete()
        .eq('product_id', item.id)
        .eq('project_id', currentProject.id);

      // Delete stock entry for this project
      const { error } = await supabase
        .from('stock')
        .delete()
        .eq('product_id', item.id)
        .eq('project_id', currentProject.id);

      if (error) {
        console.error('Failed to delete stock item:', error);
        alert(`Failed to delete "${item.name}": ${error.message}`);
      } else {
        await fetchDashboardData();
      }
    } catch (err) {
      console.error('Error deleting stock item:', err);
      alert(`An error occurred while deleting "${item.name}": ${err.message || 'Unknown error'}`);
    } finally {
      setIsDeletingProductId(null);
    }
  };

  const [dashboardData, setDashboardData] = useState({
    topProductsData: [],
    stockTableData: [],
    alerts: [],
    stats: {
      totalProducts: 0,
      totalTransactionsThisWeek: 0,
      addedThisWeek: 0,
      lowStockItems: 0,
      totalValue: '₹0.0'
    }
  });
  const [searchTerm, setSearchTerm] = useState('');

  // Dashboard data fetching
  const fetchDashboardData = useCallback(async (reportFailure = false) => {
    if (!currentProject?.id) return false;
    
    try {
      const [productsResult, stockResult, transactionsResult, alertsResult] = await Promise.all([
        supabase.from('products').select('*').eq('project_id', currentProject.id),
        supabase.from('stock').select('*').eq('project_id', currentProject.id),
        supabase.from('transactions').select('*').eq('project_id', currentProject.id),
        supabase.from('alerts').select('*').eq('project_id', currentProject.id).eq('status', 'active')
      ]);

      const queryError = [productsResult, stockResult, transactionsResult, alertsResult]
        .find((result) => result.error)?.error;
      if (queryError && reportFailure) throw queryError;

      const prods = productsResult.data || [];
      const stks = stockResult.data || [];
      const txns = transactionsResult.data || [];
      const alrts = alertsResult.data || [];

      const stockTableData = stks.map(s => {
        const p = prods.find(p => p.id === s.product_id) || {};
        return {
          id: s.product_id,
          name: p.name || 'Unknown',
          category: p.category || 'General',
          qty: s.current_qty,
          threshold: s.threshold,
          unit: p.unit || 'pcs',
          lastUpdated: new Date(s.last_updated).toLocaleDateString(),
          status: getStockStatus(s.current_qty, s.threshold)
        };
      });

      const totalProducts = prods.length;
      
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
      
      const totalTransactionsThisWeek = txns.filter(t => new Date(t.timestamp) > sevenDaysAgo).length;
      const addedThisWeek = txns.filter(t => t.type === 'inward' && new Date(t.timestamp) > sevenDaysAgo).length;
      
      const lowStockItems = stks.filter(s => isLowStock(s.current_qty, s.threshold)).length;

      // Top products
      const topProductsData = [...stockTableData]
        .sort((a, b) => b.qty - a.qty)
        .slice(0, 8)
        .map(item => ({ name: item.name, stock: item.qty }));

      // Alerts
      const mappedAlerts = alrts.map(a => {
        const p = prods.find(p => p.id === a.product_id) || {};
        return {
          id: a.id,
          text: `${p.name} is running low. Current: ${stks.find(s=>s.product_id===a.product_id)?.current_qty}, Threshold: ${stks.find(s=>s.product_id===a.product_id)?.threshold}.`,
          type: 'danger'
        };
      });

      // Total Value Mock from Qty
      const qtySum = stks.reduce((sum, s) => sum + (s.current_qty || 0), 0);
      let formattedVal = '₹0.0';
      if (qtySum > 0) {
        formattedVal = `₹${(qtySum * 3.2 / 1000).toFixed(1)}M`;
      }

      // 7-day Stock Movement timeline
      const daysMap = {};
      for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const dateKey = d.toISOString().split('T')[0];
        const dayName = d.toLocaleDateString('en-US', { weekday: 'short' });
        daysMap[dateKey] = { day: dayName, date: dateKey, Inbound: 0, Outbound: 0 };
      }

      txns.forEach(t => {
        if (!t.timestamp) return;
        const tDateKey = new Date(t.timestamp).toISOString().split('T')[0];
        if (daysMap[tDateKey]) {
          if (t.type === 'inward') {
            daysMap[tDateKey].Inbound += (Number(t.qty) || 0);
          } else if (t.type === 'outward') {
            daysMap[tDateKey].Outbound += (Number(t.qty) || 0);
          }
        }
      });

      const stockMovementData = Object.values(daysMap);

      setDashboardData({
        topProductsData,
        stockMovementData,
        stockTableData,
        alerts: mappedAlerts,
        stats: {
          totalProducts,
          totalTransactionsThisWeek,
          addedThisWeek,
          lowStockItems,
          totalValue: formattedVal
        }
      });
      return !queryError;
    } catch (err) {
      console.error('Error fetching dashboard data:', err);
      return false;
    }
  }, [currentProject?.id]);

  useEffect(() => {
    if (!currentProject?.id) return;
    
    fetchDashboardData();

    const stockSubscription = supabase
      .channel(`stock-changes-${currentProject.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stock', filter: `project_id=eq.${currentProject.id}` }, () => {
        fetchDashboardData();
      })
      .subscribe();

    return () => {
      supabase.removeChannel(stockSubscription);
    };
  }, [currentProject?.id, fetchDashboardData]);
  
  const filteredTableData = dashboardData.stockTableData.filter(item => 
    item.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
    item.category.toLowerCase().includes(searchTerm.toLowerCase())
  );

  const dismissAlert = async (id) => {
    await supabase.from('alerts').update({ status: 'dismissed' }).eq('id', id);
    fetchDashboardData();
  };

  const handleExportCSV = () => {
    if (dashboardData.stockTableData.length === 0) return;
    
    const headers = ['Product Name', 'Category', 'Current Qty', 'Threshold', 'Last Updated', 'Status'];
    const rows = dashboardData.stockTableData.map(item => [
      item.name,
      item.category,
      item.qty,
      item.threshold,
      item.lastUpdated,
      item.status
    ]);

    const csvContent = "data:text/csv;charset=utf-8," 
      + [headers.join(','), ...rows.map(e => e.join(','))].join('\n');
      
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", `${currentProject?.name}_inventory_report.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="space-y-6 font-sans">
      
      {/* Top Header inside panel matching Screenshot 2 */}
      <div className="flex flex-col md:flex-row md:items-center justify-between border-b border-slate-200/60 pb-3 -mt-2 mb-4 bg-white px-2 py-1 gap-4">
        
        {/* Navigation Tabs */}
        <div className="flex items-center gap-6">
          <button 
            onClick={() => setActiveTab('dashboard')}
            className={`pb-3 text-sm font-semibold transition-all relative cursor-pointer ${activeTab === 'dashboard' ? 'text-blue-600 font-bold border-b-2 border-blue-600' : 'text-slate-500 hover:text-slate-900'}`}
          >
            Dashboard
          </button>
          <button 
            onClick={() => setActiveTab('inventory')}
            className={`pb-3 text-sm font-semibold transition-all relative cursor-pointer ${activeTab === 'inventory' ? 'text-blue-600 font-bold border-b-2 border-blue-600' : 'text-slate-500 hover:text-slate-900'}`}
          >
            Inventory
          </button>
          <button 
            onClick={() => setActiveTab('reports')}
            className={`pb-3 text-sm font-semibold transition-all relative cursor-pointer ${activeTab === 'reports' ? 'text-blue-600 font-bold border-b-2 border-blue-600' : 'text-slate-500 hover:text-slate-900'}`}
          >
            Reports
          </button>
        </div>

        {/* Header Controls (Search, Notify, User) */}
        <div className="flex items-center gap-4">
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input 
              type="text" 
              placeholder="Search resources..."
              className="bg-slate-50 border border-slate-200/80 rounded-lg pl-9 pr-4 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-500 w-48 transition-all"
            />
          </div>
          <button className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-50 rounded-lg transition-colors relative">
            <Bell className="w-4 h-4" />
            <span className="w-1.5 h-1.5 bg-blue-600 rounded-full absolute top-1 right-1"></span>
          </button>
          <button className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-50 rounded-lg transition-colors">
            <HelpCircle className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Title & Actions Bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900 font-heading tracking-tight">
            {currentProject?.name || 'Project'} Dashboard
          </h1>
          <p className="text-slate-400 text-xs mt-0.5">
            {currentProject?.location || 'General'} • Updated just now
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button 
            onClick={handleExportCSV}
            className="px-4 py-2 text-xs font-bold border border-slate-200 text-slate-700 bg-white hover:bg-slate-50 rounded-xl transition-all flex items-center gap-2 cursor-pointer shadow-xs"
          >
            <Download className="w-3.5 h-3.5 text-slate-500" /> Export Report
          </button>
          <button 
            onClick={() => navigate('/add-stock')}
            className="btn-primary py-2 px-4 text-xs flex items-center gap-2"
          >
            <Plus className="w-3.5 h-3.5" /> New Transaction
          </button>
        </div>
      </div>

      {activeTab === 'dashboard' && (
        <>
          {/* KPI Cards Row */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            
            {/* TOTAL PRODUCTS */}
            <div className="card p-5 flex items-center justify-between">
              <div>
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Total Products</p>
                <h3 className="text-3xl font-extrabold text-slate-800 font-heading mt-1">{dashboardData.stats.totalProducts}</h3>
                <span className="text-[10px] font-bold text-green-600 flex items-center gap-0.5 mt-2 bg-green-50 px-1.5 py-0.5 rounded-md w-fit">
                  <TrendingUp className="w-3 h-3" /> +12% from last month
                </span>
              </div>
              <div className="w-12 h-12 rounded-xl bg-blue-50 flex items-center justify-center border border-blue-100/60 shadow-xs">
                <Package className="w-5 h-5 text-blue-600" />
              </div>
            </div>
            
            {/* TOTAL STOCK VALUE */}
            <div className="card p-5 flex items-center justify-between">
              <div>
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Total Stock Value</p>
                <h3 className="text-3xl font-extrabold text-slate-800 font-heading mt-1">{dashboardData.stats.totalValue}</h3>
                <span className="text-[10px] font-bold text-slate-400 mt-2 block">
                  Valuation based on current market rate
                </span>
              </div>
              <div className="w-12 h-12 rounded-xl bg-green-50 flex items-center justify-center border border-green-100/60 shadow-xs">
                <TrendingUp className="w-5 h-5 text-green-600" />
              </div>
            </div>

            {/* ADDED THIS WEEK */}
            <div className="card p-5 flex items-center justify-between">
              <div>
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Added This Week</p>
                <h3 className="text-3xl font-extrabold text-slate-800 font-heading mt-1">{dashboardData.stats.totalTransactionsThisWeek}</h3>
                <span className="text-[10px] font-bold text-slate-400 mt-2 block">
                  Last update 2h ago
                </span>
              </div>
              <div className="w-12 h-12 rounded-xl bg-indigo-50 flex items-center justify-center border border-indigo-100/60 shadow-xs">
                <BarChart3 className="w-5 h-5 text-indigo-600" />
              </div>
            </div>

            {/* LOW STOCK ITEMS */}
            <div className="card p-5 flex items-center justify-between border-red-100 bg-red-50/10">
              <div>
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Low Stock Items</p>
                <h3 className="text-3xl font-extrabold text-red-600 font-heading mt-1">{dashboardData.stats.lowStockItems}</h3>
                <span className="text-[10px] font-bold text-red-600 mt-2 block">
                  Requires immediate attention
                </span>
              </div>
              <div className="w-12 h-12 rounded-xl bg-red-50 flex items-center justify-center border border-red-100 shadow-xs">
                <AlertTriangle className="w-5 h-5 text-red-600" />
              </div>
            </div>
          </div>

          {/* Charts Row */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            
            {/* Top Products Chart Card */}
            <div className="card p-6 flex flex-col justify-between min-h-[360px]">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-4">
                <h3 className="text-sm font-bold text-slate-800 font-heading">Top Products by Stock</h3>
                <span className="text-[10px] font-semibold text-slate-400">By Qty</span>
              </div>
              
              {dashboardData.topProductsData && dashboardData.topProductsData.length > 0 ? (
                <div className="w-full h-[260px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={dashboardData.topProductsData} margin={{ top: 10, right: 10, left: -20, bottom: 25 }}>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                      <XAxis dataKey="name" tick={{ fontSize: 10, fill: '#64748b' }} interval={0} angle={-15} textAnchor="end" />
                      <YAxis tick={{ fontSize: 10, fill: '#64748b' }} />
                      <RechartsTooltip 
                        contentStyle={{ backgroundColor: '#ffffff', borderRadius: '12px', borderColor: '#e2e8f0', fontSize: '11px', boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)' }}
                        formatter={(value) => [`${value} units`, 'Stock']}
                      />
                      <Bar dataKey="stock" fill="#2563eb" radius={[6, 6, 0, 0]} maxBarSize={40} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <div className="flex-1 bg-slate-50/50 border border-slate-200/50 border-dashed rounded-xl flex flex-col items-center justify-center p-6 text-center">
                  <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center mb-3">
                    <BarChart3 className="w-5 h-5 text-slate-400" />
                  </div>
                  <h4 className="text-xs font-bold text-slate-800">No product stock data yet</h4>
                  <p className="text-[10px] text-slate-400 mt-1 max-w-[200px]">Add products or upload a bill to see top inventory.</p>
                </div>
              )}
            </div>

            {/* Stock Movement Chart Card */}
            <div className="card p-6 flex flex-col justify-between min-h-[360px]">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-4">
                <h3 className="text-sm font-bold text-slate-800 font-heading">Stock Movement (7 Days)</h3>
                <span className="text-[10px] font-semibold text-slate-400">Inbound vs Outbound</span>
              </div>
              
              {dashboardData.stockMovementData && dashboardData.stockMovementData.some(d => d.Inbound > 0 || d.Outbound > 0) ? (
                <div className="w-full h-[260px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={dashboardData.stockMovementData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                      <XAxis dataKey="day" tick={{ fontSize: 11, fill: '#64748b' }} />
                      <YAxis tick={{ fontSize: 11, fill: '#64748b' }} />
                      <RechartsTooltip 
                        contentStyle={{ backgroundColor: '#ffffff', borderRadius: '12px', borderColor: '#e2e8f0', fontSize: '11px', boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)' }}
                      />
                      <Legend wrapperStyle={{ fontSize: '11px', paddingTop: '4px' }} />
                      <Bar dataKey="Inbound" fill="#16a34a" radius={[4, 4, 0, 0]} maxBarSize={30} name="Inbound (Added)" />
                      <Bar dataKey="Outbound" fill="#dc2626" radius={[4, 4, 0, 0]} maxBarSize={30} name="Outbound (Deducted)" />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <div className="flex-1 bg-slate-50/50 border border-slate-200/50 border-dashed rounded-xl flex flex-col items-center justify-center p-6 text-center">
                  <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center mb-3">
                    <TrendingUp className="w-5 h-5 text-slate-400" />
                  </div>
                  <h4 className="text-xs font-bold text-slate-800">No stock movement yet</h4>
                  <p className="text-[10px] text-slate-400 mt-1 max-w-[200px]">Perform stock additions or deductions to track weekly movement.</p>
                </div>
              )}
            </div>
          </div>

          {/* Active Alerts Section */}
          <div className="space-y-3">
            <h2 className="text-base font-bold text-slate-800 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600" /> Active Alerts
            </h2>
            
            {dashboardData.alerts.length > 0 ? (
              <div className="grid grid-cols-1 gap-3">
                {dashboardData.alerts.map(alert => (
                  <div key={alert.id} className="p-4 bg-red-50/20 border border-red-100 rounded-xl flex flex-col md:flex-row md:items-center justify-between gap-4">
                    <div className="flex items-start gap-3">
                      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
                      <p className="text-xs text-slate-700 font-medium leading-relaxed">{alert.text}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button 
                        onClick={() => dismissAlert(alert.id)}
                        className="px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-100 bg-white border border-slate-200 rounded-lg font-bold transition-all flex items-center gap-1.5 cursor-pointer shadow-xs"
                      >
                        <X className="w-3.5 h-3.5 text-slate-500" /> Dismiss
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="card p-6 flex flex-col items-center justify-center text-center bg-white border border-slate-200">
                <div className="w-10 h-10 rounded-full bg-green-50 flex items-center justify-center mb-3">
                  <ShieldCheck className="w-5 h-5 text-green-600" />
                </div>
                <h4 className="text-xs font-bold text-slate-800">Systems clear</h4>
                <p className="text-[10px] text-slate-400 mt-1">No critical stock alerts or delivery delays detected at this time.</p>
              </div>
            )}
          </div>

          {/* Bottom Grid (Site View & Upload Manifest) */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            
            {/* Site View */}
            <div className="lg:col-span-2 card p-4 flex flex-col min-h-[260px] relative overflow-hidden group">
              <img 
                src="https://images.unsplash.com/photo-1586528116311-ad8dd3c8310d?auto=format&fit=crop&w=800&q=80" 
                alt="Warehouse Depot" 
                className="absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition-transform duration-700" 
              />
              {/* Glass overlay */}
              <div className="absolute inset-0 bg-gradient-to-t from-slate-950/80 via-slate-950/20 to-transparent"></div>
              <div className="mt-auto relative z-10 p-2">
                <span className="px-2 py-0.5 bg-blue-600 text-white text-[9px] font-bold rounded-md tracking-wider uppercase">Site View</span>
                <h4 className="text-sm font-bold text-white mt-1.5 tracking-tight font-heading">
                  {currentProject?.location ? `${currentProject.location} Main Hub` : 'Warehouse Depot'} (Zone A)
                </h4>
              </div>
            </div>

            {/* Upload Manifest Card */}
            <div className="card p-6 bg-slate-50/30 border border-slate-200/80 flex flex-col justify-between min-h-[260px] text-center">
              <div className="flex flex-col items-center">
                <div className="w-12 h-12 rounded-full bg-blue-50 border border-blue-100 flex items-center justify-center mb-4">
                  <UploadCloud className="w-6 h-6 text-blue-600" />
                </div>
                <h4 className="text-xs font-bold text-slate-800 font-heading">Upload Manifest</h4>
                <p className="text-[10px] text-slate-400 mt-1 max-w-[200px]">Drag and drop CSV or PDF documents to sync inventory.</p>
              </div>
              <button 
                onClick={() => navigate('/add-stock')}
                className="w-full py-2.5 bg-white hover:bg-slate-50 border border-slate-200 text-blue-600 font-bold text-xs rounded-xl transition-colors shadow-xs cursor-pointer"
              >
                Select Files
              </button>
            </div>
          </div>
        </>
      )}

      {activeTab === 'inventory' && (
        /* Current Stock Table View matching Screenshot 6 layout principles */
        <div className="card overflow-hidden">
          <div className="p-4 md:p-6 border-b border-slate-100 bg-white flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-bold text-slate-800 font-heading">Current Stock</h2>
              <p className="text-xs text-slate-400">View current quantities and alert thresholds for this warehouse</p>
              {renameMessage && <p role="status" className="text-xs text-green-700 mt-1">{renameMessage}</p>}
              {renameRefreshWarning && <p role="status" className="text-xs text-amber-700 mt-1">{renameRefreshWarning}</p>}
            </div>
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input 
                type="text" 
                placeholder="Search products..." 
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="input-field pl-9 py-1.5 text-xs w-full sm:w-64"
              />
            </div>
          </div>
          
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200/60 text-slate-400">
                  <th className="p-4 text-[10px] font-bold uppercase tracking-wider whitespace-nowrap">Product Name</th>
                  <th className="p-4 text-[10px] font-bold uppercase tracking-wider whitespace-nowrap">Category</th>
                  <th className="p-4 text-[10px] font-bold uppercase tracking-wider whitespace-nowrap">Current Qty</th>
                  <th className="p-4 text-[10px] font-bold uppercase tracking-wider whitespace-nowrap">Threshold</th>
                  <th className="p-4 text-[10px] font-bold uppercase tracking-wider whitespace-nowrap">Last Updated</th>
                  <th className="p-4 text-[10px] font-bold uppercase tracking-wider whitespace-nowrap">Status</th>
                  <th className="p-4 text-[10px] font-bold uppercase tracking-wider whitespace-nowrap text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {filteredTableData.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/50 transition-colors">
                    <td className="p-4 font-bold text-slate-800 text-xs">{item.name}</td>
                    <td className="p-4 text-xs text-slate-400">{item.category}</td>
                    <td className="p-4 text-xs">
                      {editingProductId === item.id ? (
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            min="0"
                            value={editingQtyVal}
                            onChange={(e) => setEditingQtyVal(e.target.value)}
                            className="w-16 px-2 py-1 text-xs border border-blue-500 rounded-lg focus:outline-none bg-white text-slate-800 font-bold text-center"
                            placeholder="Qty"
                          />
                          <input
                            type="text"
                            value={editingUnitVal}
                            onChange={(e) => setEditingUnitVal(e.target.value)}
                            className="w-14 px-1.5 py-1 text-xs border border-slate-300 rounded-lg focus:outline-none bg-white text-slate-700 text-center"
                            placeholder="Unit"
                          />
                        </div>
                      ) : (
                        <>
                          <span className="font-extrabold text-slate-800">{item.qty}</span>
                          <span className="text-[10px] text-slate-400 ml-1">{item.unit}</span>
                        </>
                      )}
                    </td>
                    <td className="p-4 text-xs">
                      {editingProductId === item.id ? (
                        <input
                          type="number"
                          min="0"
                          value={editingThresholdVal}
                          onChange={(e) => setEditingThresholdVal(e.target.value)}
                          className="w-20 px-2 py-1 text-xs border border-blue-500 rounded-lg focus:outline-none bg-white text-slate-800 font-bold text-center"
                          placeholder="Unset"
                        />
                      ) : (
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-slate-700">
                            {item.threshold !== null && item.threshold !== undefined ? `${item.threshold} ${item.unit || ''}` : <span className="text-slate-400 italic font-normal">Unset (10 default)</span>}
                          </span>
                          <button
                            onClick={() => handleOpenThresholdModal(item)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold text-blue-600 bg-blue-50 hover:bg-blue-100 hover:text-blue-700 rounded-md transition-colors cursor-pointer border border-blue-200/60 shadow-2xs"
                            title={`Set threshold for ${item.name}`}
                          >
                            <Sliders className="w-2.5 h-2.5" /> Set Threshold
                          </button>
                        </div>
                      )}
                    </td>
                    <td className="p-4 text-xs text-slate-400">{item.lastUpdated}</td>
                    <td className="p-4">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[9px] font-bold border ${item.status === 'Healthy' ? 'bg-green-50 text-green-700 border-green-200' : item.status === 'Out of Stock' ? 'bg-slate-100 text-slate-700 border-slate-300' : 'bg-red-50 text-red-700 border-red-200'}`}>
                        {item.status}
                      </span>
                    </td>
                    <td className="p-4 text-right">
                      {editingProductId === item.id ? (
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => handleSaveRow(item.id)}
                            disabled={isSavingRow}
                            className="p-1.5 text-white bg-green-600 hover:bg-green-700 rounded-lg transition-colors cursor-pointer shadow-xs"
                            title="Save changes"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={handleCancelEditRow}
                            className="p-1.5 text-slate-500 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
                            title="Cancel"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => handleOpenThresholdModal(item)}
                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors cursor-pointer"
                            title="Set Threshold"
                          >
                            <Sliders className="w-3.5 h-3.5" />
                          </button>
                          {(user?.role === 'admin' || (user?.role === 'manager' && user.project_id === currentProject?.id)) && (
                            <button
                              onClick={() => {
                                setRenameError('');
                                setRenameMessage('');
                                setRenameRefreshWarning('');
                                setRenameConflictMatches([]);
                                setRenameConfirmationOpen(false);
                                setRenamingProduct(item);
                                setNewProductName(item.name);
                              }}
                              className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors cursor-pointer"
                              title={`Rename ${item.name}`}
                              aria-label={`Rename ${item.name}`}
                            >
                              <PencilLine className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            onClick={() => handleStartEditRow(item)}
                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors cursor-pointer"
                            title="Edit product"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => handleDeleteRow(item)}
                            disabled={isDeletingProductId === item.id}
                            className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                            title="Delete product"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
                {filteredTableData.length === 0 && (
                  <tr>
                    <td colSpan="7" className="p-8 text-center text-slate-400 text-xs">
                      {dashboardData.stockTableData.length === 0 ? "No products added yet. Upload a bill to get started." : "No products found matching your search."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === 'reports' && (
        /* Reports tab */
        <div className="card p-8 text-center max-w-lg mx-auto">
          <FileText className="w-12 h-12 text-slate-300 mx-auto mb-4" />
          <h3 className="text-base font-bold text-slate-800 font-heading">Reports & Analytics</h3>
          <p className="text-slate-500 text-xs mt-1 mb-6">Download compiled reports, audits, and performance indicators below.</p>
          <div className="space-y-3">
            <button 
              onClick={handleExportCSV}
              className="w-full flex items-center justify-between p-4 rounded-xl border border-slate-200 hover:bg-slate-50 transition-colors text-left"
            >
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-blue-50 flex items-center justify-center">
                  <FileText className="w-4 h-4 text-blue-600" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-slate-800 leading-tight">Stock Inventory CSV</h4>
                  <p className="text-[10px] text-slate-400 mt-0.5">Complete record of current stock items</p>
                </div>
              </div>
              <ChevronRight className="w-4 h-4 text-slate-400" />
            </button>
            <div className="w-full flex items-center justify-between p-4 rounded-xl border border-slate-200 opacity-60 text-left">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-green-50 flex items-center justify-center">
                  <Calendar className="w-4 h-4 text-green-600" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-slate-800 leading-tight">Monthly Audit Report</h4>
                  <p className="text-[10px] text-slate-400 mt-0.5">Calculated compliance and health index</p>
                </div>
              </div>
              <ChevronRight className="w-4 h-4 text-slate-400" />
            </div>
          </div>
        </div>
      )}

      {renamingProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-base font-bold text-slate-900">{renameConfirmationOpen ? 'Confirm product rename' : 'Rename product'}</h3>
            {!renameConfirmationOpen ? (
              <>
                <p className="mt-1 text-xs text-slate-500">Stock and transaction history stay with this product.</p>
                <p className="mt-4 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
                  Current name: <strong className="text-slate-800">{renamingProduct.name}</strong>
                </p>
                <label htmlFor="new-product-name" className="mt-4 block text-xs font-semibold text-slate-600">New product name</label>
                <input
                  id="new-product-name"
                  autoFocus
                  value={newProductName}
                  onChange={(event) => setNewProductName(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Enter') handleRequestRenameConfirmation(); }}
                  className="input-field mt-1 w-full"
                  maxLength={200}
                />
              </>
            ) : (
              <div className="mt-4 space-y-3 text-xs">
                <p className="rounded-lg bg-slate-50 px-3 py-2 text-slate-700">
                  Rename <strong>{renamingProduct.name}</strong> to <strong>{newProductName}</strong>?
                </p>
                <p className="rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 leading-relaxed text-blue-800">
                  The previous name, “{renamingProduct.name}”, will be retained as an alias for future bill scanning. Stock and transaction history will remain linked to this product.
                </p>
              </div>
            )}
            {renameError && <p role="alert" className="mt-2 text-xs text-red-700">{renameError}</p>}
            {renameConflictMatches.length > 0 && (
              <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="text-xs font-semibold text-amber-900">Existing product to inspect</p>
                {renameConflictMatches.map((product) => (
                  <div key={product.id} className="mt-2 flex items-center justify-between gap-3 text-xs">
                    <span className="text-amber-900">{product.name}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingProduct(null);
                        setActiveTab('inventory');
                        setSearchTerm(product.name);
                      }}
                      className="font-semibold text-blue-700 underline"
                    >Review</button>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  if (renameConfirmationOpen) {
                    setRenameConfirmationOpen(false);
                    setRenameError('');
                  } else {
                    setRenamingProduct(null);
                    setRenameError('');
                  }
                }}
                disabled={isRenamingProduct}
                className="rounded-lg bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200 disabled:opacity-50"
              >{renameConfirmationOpen ? 'Back' : 'Cancel'}</button>
              <button
                type="button"
                onClick={renameConfirmationOpen ? handleRenameProduct : handleRequestRenameConfirmation}
                disabled={isRenamingProduct}
                className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >{isRenamingProduct ? 'Saving…' : renameConfirmationOpen ? 'Confirm and Save Changes' : 'Save Changes'}</button>
            </div>
          </div>
        </div>
      )}

      {/* Set Threshold Modal */}
      {thresholdModalItem && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl border border-slate-100 max-w-sm w-full overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-blue-50 flex items-center justify-center text-blue-600">
                  <Sliders className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-800 font-heading">Set Alert Threshold</h3>
                  <p className="text-[11px] text-slate-400 mt-0.5">Configure low stock warning trigger</p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleCloseThresholdModal}
                className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
                title="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <div className="bg-slate-50 p-3 rounded-xl border border-slate-100">
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Product</div>
                <div className="text-xs font-bold text-slate-800 mt-0.5">{thresholdModalItem.name}</div>
                <div className="flex items-center gap-3 mt-2 text-[11px] text-slate-500">
                  <span>Current Stock: <strong className="text-slate-700">{thresholdModalItem.qty} {thresholdModalItem.unit || ''}</strong></span>
                  <span>Category: <strong className="text-slate-700">{thresholdModalItem.category || 'General'}</strong></span>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Low Stock Threshold ({thresholdModalItem.unit || 'units'})
                </label>
                <input
                  type="number"
                  min="0"
                  value={newThresholdInput}
                  onChange={(e) => setNewThresholdInput(e.target.value)}
                  placeholder="e.g. 10"
                  className="input-field w-full text-sm font-semibold text-slate-800"
                  autoFocus
                />
                <p className="text-[10px] text-slate-400 mt-1.5 leading-relaxed">
                  An alert will automatically trigger whenever the stock quantity for this product falls below this number.
                </p>
              </div>
            </div>

            <div className="p-4 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={handleCloseThresholdModal}
                disabled={isSavingThreshold}
                className="px-3.5 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-200/70 rounded-lg transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveThreshold}
                disabled={isSavingThreshold}
                className="px-4 py-1.5 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 shadow-xs"
              >
                {isSavingThreshold ? 'Saving...' : 'Save Threshold'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
